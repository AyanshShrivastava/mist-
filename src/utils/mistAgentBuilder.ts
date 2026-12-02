import type {
  AgentToolActivity,
  AiProviderConfig,
  BuilderTelemetrySummary,
  McpApprovalRequest,
  McpServerConfig,
  McpServerCredential,
  McpToolDefinition,
  MistProject,
  PreviewConsoleEntry,
  PreviewHealthSnapshot,
  ProjectFile,
  TerminalLogEntry,
  VerificationSummaryReport,
  WebSearchConfig,
  WebSearchMode,
  WebSearchOutcome,
} from '../types/mist';
import {
  callByokAgentTurn,
  callByokCompletionRaw,
  compactAgentMessages,
  ProviderHttpError,
  type ByokChatMessage,
  type ByokMessageContentPart,
  type ByokToolCall,
  type ByokToolDefinition,
} from './byokClient';
import {
  buildCompactProjectManifest,
  classifyPromptIntent,
  evaluateRequirementsAndVerification,
} from './mistBuilderIntelligence';
import {
  inspectRenderedPreviewInBrowser,
  type PreviewInspectionResult,
} from './previewInspector';
import { redactSecrets } from './aiErrors';
import { createSafeId, maskApiKey, mergeProjectFiles, normalizeProjectFilePath } from './projectOps';
import {
  applyVfsEditFile,
  applyVfsWriteFile,
  executeSandboxTerminalCommand,
  type SandboxBuildBundleFn,
} from './mistSandboxRunner';
import {
  classifyMcpToolSensitivity,
  connectAndDiscoverMcpTools,
  invokeMcpServerTool,
  sanitizeMcpError,
} from './mcpClient';
import {
  formatRetrievedSourcesForPrompt,
  formatSearchFailureForPrompt,
  MAX_SEARCH_REQUESTS_PER_INTERACTION,
  WebSearchError,
  type WebSearchService,
} from './webSearchService';
import {
  needsWebSearch,
  validateAndExtractCitations,
} from '../data/webSearch';
import { validateProjectFilesPayload, sanitizeErrorMessage, type LookupFn } from './serverSecurity';

export interface ConnectedMcpToolBinding {
  qualifiedName: string;
  server: McpServerConfig;
  credential?: McpServerCredential;
  tool: McpToolDefinition;
}

export interface AgentBuilderParams {
  mode: 'generate' | 'refine' | 'verify_preview';
  instruction: string;
  projectName?: string;
  initialFiles?: ProjectFile[];
  selectedElement?: { tagName: string; textContent: string; className: string };
  enableAppAi: boolean;
  config: AiProviderConfig;
  searchMode?: WebSearchMode;
  searchConfig?: WebSearchConfig;
  searchService?: WebSearchService;
  mcpServers?: McpServerConfig[];
  mcpCredentials?: Record<string, McpServerCredential>;
  onMcpCredentialUpdated?: (updated: McpServerCredential) => Promise<void> | void;
  requestMcpApproval?: (req: McpApprovalRequest) => Promise<boolean>;
  previewConsoleEntries?: PreviewConsoleEntry[];
  previewHealth?: PreviewHealthSnapshot;
  runBundle: SandboxBuildBundleFn;
  signal: AbortSignal;
  aiFetchImpl?: typeof fetch;
  searchFetchImpl?: typeof fetch;
  mcpFetchImpl?: typeof fetch;
  skipDnsLookup?: boolean;
  lookupFn?: LookupFn;
  maxIterations?: number;
  enablePreviewInspection?: boolean;
  inspectPreviewImpl?: (
    html: string,
    opts?: { waitMs?: number; clickSelector?: string },
  ) => Promise<PreviewInspectionResult>;
  retryOptions?: {
    maxRetries?: number;
    baseRetryDelayMs?: number;
    maxRetryDelayMs?: number;
  };
  onEvent?: (event: Record<string, unknown>) => void;
}

export interface AgentBuilderResult {
  projectName: string;
  description: string;
  summary: string;
  files: ProjectFile[];
  changedFiles: string[];
  toolActivities: AgentToolActivity[];
  terminalEntries: TerminalLogEntry[];
  searchOutcome?: WebSearchOutcome;
  buildVerified: boolean;
  buildError?: string;
  telemetry?: BuilderTelemetrySummary;
  verificationReport?: VerificationSummaryReport;
  firstAttemptReport?: VerificationSummaryReport;
  previewInspection?: PreviewInspectionResult;
  checkpointSaved?: boolean;
  failureDiagnosis?: string;
}

const MIST_AGENT_SYSTEM_PROMPT = `You are Mist Agent, an elite autonomous software architect, product designer, UI engineer, and debugger.
You operate inside Mist's isolated project workspace with real tools and a real sandboxed terminal.
Never pretend you edited files or ran checks without actually invoking tools and reading their outputs.

BUILT-IN CAPABILITIES & WORKFLOW:
1. Explore & Plan Efficiency:
   - In refine or debug tasks, use \`list_files\`, \`read_file\`, and \`search_files\` to inspect only affected modules before editing. Avoid re-reading unchanged files.
   - Use \`write_files\` to create or update multiple cohesive files in a single tool call when scaffolding new features or refactoring cleanly (dramatically lowers latency and rate-limit overhead).
   - Use \`edit_file\` for surgical line-level fixes on existing files and \`delete_file\` to remove obsolete files.
2. Production Architecture & Implementation Completeness:
   - Build complete React 19 + TypeScript (.tsx) + Tailwind CSS v4 (CSS starts with \`@import "tailwindcss";\`) + Three.js / Express WebSocket apps with genuine working gameplay/business logic, clear contrast (always set explicit light text colors like \`text-white\` on dark scrims), accessibility, and zero horizontal overflow on desktop (1280x800) and mobile landscape (844x390).
   - "src/App.tsx" MUST exist, export \`export default function App()\`, and actively import and exercise EVERY helper/enemy/HUD/control module you create — NEVER leave unimported dead files (like unused enemies.ts or omitted multiplayer servers).
   - "src/index.css" MUST exist and start with \`@import "tailwindcss";\`.
   - For 3D tactical shooters / outdoor environments (unless a dark/night theme was specifically requested): use \`THREE.PerspectiveCamera\`, coherent sunlit sky gradient dome + exponential fog + \`DirectionalLight\` + \`HemisphereLight\`, textured terrain + roads + varied buildings/hills/trees, obstacle AABB collisions, \`PointerLockControls\` or pointer-lock + mouse-drag look fallback, camera-relative WASD + \`Space\` jump/gravity, centered crosshair, raycast shooting + tracers + ammo/reload + HP/K-D HUD, active spawned enemy bots from \`src/game/enemies.ts\`, >= 2 distinct selectable maps, responsive \`window.addEventListener('resize', ...)\`, complete \`844x390\` mobile horizontal controls (thumbstick, touch look pad, Fire/Aim/Jump/Reload), and real WebSocket \`server/\` + client multiplayer when requested.
   - Allowed client imports: \`react\`, \`react-dom/client\`, \`lucide-react\`, \`motion/react\`, \`framer-motion\`, \`three\`, \`three/addons/*\`, and local relative imports (\`./components/...\`). Never invent non-existent packages or broken URLs.
   - Never use \`// TODO\`, empty click handlers, \`alert()\`, or fake \`localStorage\` when real backend APIs/WebSockets are required.
   - Generated apps must NEVER prompt end users for API keys. When interactive App AI is enabled/requested, call \`fetch('/api/app-ai', ...)\` or \`window.mistAI\`.
3. Mandatory Terminal Build + Chrome Visual/Gameplay Verification:
   - Before presenting your final answer, ALWAYS call \`run_terminal\` with \`{ "command": "build" }\` (runs TypeScript + esbuild + Tailwind in the isolated sandbox) and, when available, \`inspect_preview\` to verify the live post-CTA rendered screenshot, sky/HUD contrast, reticle centering, input delta, and mobile layout.
   - Fix EVERY build, runtime, contrast, dead-code, or missing-feature issue before finishing.
4. External Tools & Honest Reporting:
   - Never fabricate MCP tool output or claim features are verified if they are partial, dead-code, or unexecuted.`;

function extractJsonObjectSafe(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;
  try {
    const parsed = JSON.parse(candidate);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    const first = candidate.indexOf('{');
    const last = candidate.lastIndexOf('}');
    if (first !== -1 && last > first) {
      try {
        const parsed = JSON.parse(candidate.slice(first, last + 1));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function buildCoreTools(allowWebSearch: boolean, allowPreviewInspect: boolean): ByokToolDefinition[] {
  const tools: ByokToolDefinition[] = [
    {
      type: 'function',
      function: {
        name: 'list_files',
        description: 'List all files currently in the Mist project workspace with line and byte counts.',
        parameters: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read contents of a file in the project workspace with optional line range.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Workspace-relative file path, e.g. src/App.tsx' },
            startLine: { type: 'integer', description: '1-based start line (optional)' },
            endLine: { type: 'integer', description: '1-based inclusive end line (optional)' },
          },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'search_files',
        description: 'Search for a text or regex pattern across all project workspace files.',
        parameters: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: 'Substring or regex pattern to match' },
            pathFilter: { type: 'string', description: 'Optional path filter substring' },
          },
          required: ['pattern'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'write_file',
        description: 'Create a new file or completely replace a single file in the project workspace.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path such as src/App.tsx or src/components/Header.tsx' },
            content: { type: 'string', description: 'Complete file content (never truncated)' },
          },
          required: ['path', 'content'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'write_files',
        description:
          'Batch-write multiple cohesive workspace files in a single tool call to avoid sequential RPM rate-limit bottlenecks and cut redundant context turns.',
        parameters: {
          type: 'object',
          properties: {
            files: {
              type: 'array',
              description: 'Array of { path, content } objects to write together cleanly.',
              items: {
                type: 'object',
                properties: {
                  path: { type: 'string' },
                  content: { type: 'string' },
                },
                required: ['path', 'content'],
              },
            },
          },
          required: ['files'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'edit_file',
        description: 'Perform an exact, surgical search-and-replace inside an existing workspace file.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Existing file path, e.g. src/App.tsx' },
            target: { type: 'string', description: 'Exact verbatim snippet to replace (must match uniquely)' },
            replacement: { type: 'string', description: 'Replacement snippet' },
          },
          required: ['path', 'target', 'replacement'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'delete_file',
        description: 'Delete an unneeded file from the project workspace (cannot delete src/App.tsx).',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative file path to remove' },
          },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'run_terminal',
        description:
          'Run a real command inside Mist’s isolated project sandbox terminal. Use "build" (tsc + esbuild + Tailwind), "typecheck", "ls", "cat <path>", "grep <pattern>", or "node <script.ts>".',
        parameters: {
          type: 'object',
          properties: {
            command: {
              type: 'string',
              description: 'Sandbox command to execute, e.g. "build", "typecheck", "node src/test.ts"',
            },
          },
          required: ['command'],
        },
      },
    },
  ];

  if (allowPreviewInspect) {
    tools.push({
      type: 'function',
      function: {
        name: 'inspect_preview',
        description:
          'Compile and run the live app in headless Chrome WebGL (clicking DEPLOY/Play automatically), inspect desktop (1280x800) & mobile landscape (844x390), check sky/HUD contrast, reticle centering, gameplay input delta, and requirement reachability.',
        parameters: {
          type: 'object',
          properties: {
            clickSelector: { type: 'string', description: 'Optional CSS selector to click before inspecting gameplay.' },
          },
        },
      },
    });
  }

  if (allowWebSearch) {
    tools.push({
      type: 'function',
      function: {
        name: 'web_search',
        description: 'Search the live web for real documentation, libraries, facts, or API details.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search query string' },
          },
          required: ['query'],
        },
      },
    });
  }

  return tools;
}

function buildActiveKeySummary(config: AiProviderConfig): string {
  const providerTitle = config.name?.trim() || config.provider || 'BYOK Provider';
  const masked = maskApiKey(config.apiKey);
  if (!masked) {
    return `- Active Provider/Model: ${providerTitle} (${config.model})`;
  }
  return `- The user's active BYOK API key (${masked} on ${providerTitle} · ${config.model}) IS ALREADY CONFIGURED AND ACTIVE in Mist — if interactive App AI is enabled, POST /api/app-ai automatically authenticates using that key (never prompt users for an API key).`;
}

function buildMultimodalScreenshotParts(
  promptText: string,
  inspection?: PreviewInspectionResult,
): string | ByokMessageContentPart[] {
  const parts: ByokMessageContentPart[] = [{ type: 'text', text: promptText }];
  if (inspection?.screenshotDataUrl && /^data:image\/(png|jpeg|jpg|webp);base64,/i.test(inspection.screenshotDataUrl)) {
    parts.push({ type: 'image_url', image_url: { url: inspection.screenshotDataUrl, detail: 'high' } });
  }
  if (inspection?.mobileScreenshotDataUrl && /^data:image\/(png|jpeg|jpg|webp);base64,/i.test(inspection.mobileScreenshotDataUrl)) {
    parts.push({ type: 'image_url', image_url: { url: inspection.mobileScreenshotDataUrl, detail: 'low' } });
  }
  return parts.length > 1 ? parts : promptText;
}

function buildDomainArchitectureDirective(prompt: string, files: ProjectFile[]): string {
  const profile = classifyPromptIntent(prompt, files);
  const checklist: string[] = [
    '- SANDBOX EFFICIENCY: Mist sandbox ALREADY provides React 19, Tailwind v4, Lucide, Motion, and Three.js. Do NOT run `npm install` or waste files creating `vite.config.ts`, `tsconfig.json`, `package.json`, or `src/declarations.d.ts` — always put explicit `text-white` / high-contrast text colors directly on JSX containers and use `run_terminal({ "command": "build" })`.',
  ];

  if (profile.domain === 'game_3d') {
    checklist.push(
      '- MODULAR ARCHITECTURE: Batch your complete multi-module codebase in ONE `write_files` call (`src/index.css`, `src/game/mapBuilder.ts`, `src/game/weapons.ts`, `src/game/enemies.ts`, `src/components/GameHUD.tsx`, `src/components/MobileControls.tsx`, `server/gameServer.ts`, wired in `src/App.tsx`).',
      '- 3D ENGINE, SKY & GROUND: Use THREE.PerspectiveCamera + THREE.WebGLRenderer({ antialias: true }). ALWAYS create a textured ground/terrain plane (`receiveShadow = true`), coherent sunlit sky gradient dome + exponential fog + DirectionalLight + HemisphereLight (never leave floating rocks without ground or spawn facing a blocking wall).',
      '- 1P WEAPON & PHYSICS: Render a first-person weapon viewmodel attached to camera, pointer-lock mouse look wrapped in `try { canvas.requestPointerLock?.(); } catch {}` WITH click/drag-look fallback (never crash if Pointer Lock throws WrongDocumentError in iframes), camera-relative WASD, Space jump + gravity + ground detection, and AABB obstacle collision sliding.',
      '- HUD & RETICLE: Put explicit `text-white` high-contrast HUD badges, center the aiming reticle (`fixed inset-0 flex items-center justify-center pointer-events-none`), and place 844x390 touch controls (thumbstick, look pad, Fire, Aim, Jump, Reload) without overlapping HP/Ammo.',
      '- COMBAT & BOTS: Import `enemies.ts` into `src/App.tsx` so active 3D bots spawn, patrol, take damage, die, and respawn with raycast shooting + tracers + `R` reload.',
    );
    if (profile.wantsMultipleMaps) {
      checklist.push('- MULTIPLE MAPS: Build >= 2 genuinely distinct selectable maps with separate geometry/colliders/spawn points and clean map-switching teardown.');
    }
    if (profile.wantsMultiplayer) {
      checklist.push('- MULTIPLAYER: Implement real WebSocket server code (`server/gameServer.ts`) + client WebSocket sync with player join/leave/state validation without crashing standalone local gameplay.');
    }
  } else if (profile.wants2dCanvas) {
    checklist.push(
      '- 2D CANVAS ARCHITECTURE: Always mount a crisp DPR-scaled `<canvas className="block w-full h-full touch-none" />` at root across phases, driven by a delta-clamped `requestAnimationFrame` loop in refs (dt <= 0.05).',
      '- INTERACTION & MOBILE: Wire keyboard (Arrows/WASD/Space) AND non-overlapping pointer/touch buttons cleanly on 844x390.',
    );
  } else if (profile.wantsAppAi) {
    checklist.push(
      '- AI CHAT APP ARCHITECTURE (ChatGPT/Gemini caliber): Build multi-thread sidebar history + "New Chat" button, explicit `text-white`/`text-zinc-100` readable contrast, prompt composer textarea (Enter to send), formatted message bubbles with code blocks & copy buttons, persona/model selector, and loading indicator.',
      '- REAL BACKEND AI: Call `fetch("/api/app-ai", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt, messages, systemInstruction }) })` parsing `data.text || data.response` — NEVER prompt users to enter an API key.',
    );
  } else {
    checklist.push(
      '- INTERACTIVE WEB APP ARCHITECTURE: Every navigation tab, search/filter, form, modal, and primary CTA button must drive real state updates cleanly with high explicit contrast and zero horizontal overflow on 1280x800 and 844x390.',
    );
  }

  return `\nDOMAIN ARCHITECTURE & ACCEPTANCE CHECKLIST:\n${checklist.join('\n')}`;
}

function buildInitialUserMessage(
  params: AgentBuilderParams,
  files: ProjectFile[],
  initialSearchContext?: string,
): string | ByokMessageContentPart[] {
  const aiDirective = params.enableAppAi
    ? '- Interactive App AI is ENABLED for this project: use real `fetch("/api/app-ai", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt, messages, systemInstruction }) })` or `window.mistAI.complete(...)` with loading/error handling.'
    : '- Do NOT add unrequested chatbots or `/api/app-ai` widgets unless asked.';

  const modelNote = buildActiveKeySummary(params.config);
  const searchSuffix = initialSearchContext ? `\n\n${initialSearchContext}` : '';
  const domainChecklist = buildDomainArchitectureDirective(params.instruction, files);

  if (params.mode === 'generate') {
    const promptText = `Create a complete, high-craft interactive React + TypeScript + Tailwind CSS application for this request:
"${params.instruction.trim()}"

${aiDirective}
${modelNote}${domainChecklist}${searchSuffix}

Batch cohesive, COMPLETE, NON-STUBBED implementation files cleanly with \`write_files\` on your first step (for complex 3D/multiplayer/AI apps, write full working implementations in every module on turn 1 — NEVER leave skeletal 10-line placeholders), verify EVERY requirement module is imported/reachable from \`src/App.tsx\`, call \`run_terminal({ "command": "build" })\` cleanly before finishing${params.enablePreviewInspection ? ' and `inspect_preview` if available' : ''}.
When finished, summarize what you built and respond with:
{"projectName":"Short Title","description":"One sentence summary","summary":"Concise summary of verified work"}`;
    return promptText;
  }

  const curated = buildCompactProjectManifest(files, params.instruction, {
    maxFileBodies: params.mode === 'verify_preview' ? 5 : 4,
    maxChars: 14_000,
  });

  if (params.mode === 'refine') {
    const elemNote = params.selectedElement
      ? `\nSelected visual element in preview: <${params.selectedElement.tagName}> className="${params.selectedElement.className}" text="${params.selectedElement.textContent}"`
      : '';
    return `Refine the existing Mist project "${params.projectName || 'Mist App'}" according to this instruction:
"${params.instruction.trim()}"${elemNote}

${aiDirective}
${modelNote}${domainChecklist}${searchSuffix}

Project Symbol Manifest:
${curated.manifestText}

Most Relevant Files (call \`read_file\` only for omitted modules if needed):
${curated.selectedFilesText}

Apply surgical edits with \`edit_file\`, \`write_file\`, or \`write_files\` across every affected file, and ALWAYS run \`run_terminal\` with \`{ "command": "build" }\` before finishing.
When finished, respond with a concise summary or JSON \`{"summary":"..."}\`.`;
  }

  const consoleText = (params.previewConsoleEntries || [])
    .slice(-20)
    .map((c) => `[${c.level}] ${c.message}${c.source ? ` (${c.source}:${c.line ?? '?'})` : ''}`)
    .join('\n');

  const h = params.previewHealth;
  const healthSummary = h
    ? [
        `Viewport: ${h.viewportWidth}x${h.viewportHeight}, MobileLandscapeOverflow: ${h.mobileLandscapeOverflowPx ?? 'n/a'}px`,
        `Elements: ${h.elementCount}, Canvases: ${h.canvasCount}, Luminance: ${h.meanLuminance ?? 'n/a'}, NearBlackRatio: ${h.nearBlackRatio ?? 'n/a'}`,
        `HUD Contrast OK: ${h.hudContrastOk ?? 'n/a'}, Reticle Centered: ${h.reticleCentered ?? 'n/a'}, CanvasFrameDelta: ${h.canvasFrameDelta ?? 'n/a'}`,
        `Runtime errors: ${h.runtimeErrorCount}, Console errors: ${h.consoleErrorCount}`,
      ].join('\n')
    : 'No DOM health metrics captured.';

  const textPart = `LIVE PREVIEW INSPECTION & AUTO-FIX REQUEST for "${params.projectName || 'Mist App'}":
User/System context: ${params.instruction}

${modelNote}${domainChecklist}

Captured Preview DOM & Layout Health:
${healthSummary}

Captured Browser Runtime Console / Errors:
${consoleText || '(none)'}

Project Symbol Manifest:
${curated.manifestText}

Relevant Files:
${curated.selectedFilesText}

Diagnose every runtime error, blank/dark sky, contrast bug, missing mechanic, or unimported dead file. Fix ALL issues cleanly using \`edit_file\` / \`write_files\` / \`write_file\`, and run \`run_terminal({ "command": "build" })\` before finishing.
Respond with JSON \`{"summary":"What was fixed and verified"}\`.`;

  if (h?.screenshotDataUrl && /^data:image\/(png|jpeg|jpg|webp);base64,/i.test(h.screenshotDataUrl)) {
    return [
      { type: 'text', text: textPart },
      { type: 'image_url', image_url: { url: h.screenshotDataUrl, detail: 'high' } },
    ];
  }
  return textPart;
}

export async function runMistBuilderAgent(params: AgentBuilderParams): Promise<AgentBuilderResult> {
  const promptDomain = classifyPromptIntent(params.instruction, params.initialFiles || []).domain;
  const defaultIterBudget = promptDomain === 'game_3d' || promptDomain === 'fullstack_app' ? 10 : 8;
  const maxIterations = Math.min(12, Math.max(2, params.maxIterations ?? defaultIterBudget));
  let files: ProjectFile[] = params.initialFiles ? validateProjectFilesPayload(params.initialFiles) : [];
  const changedFiles = new Set<string>();
  const toolActivities: AgentToolActivity[] = [];
  const terminalEntries: TerminalLogEntry[] = [];
  let dirtySinceLastBuild = false;
  let lastBuildResult: { exitCode: number; stdout: string; stderr: string } | null = null;

  let searchRequestsUsed = 0;
  let searchOutcome: WebSearchOutcome = {
    status: 'skipped',
    queries: [],
    sources: [],
  };

  const emit = (event: Record<string, unknown>) => {
    params.onEvent?.(event);
  };

  // Automatic initial web research when enabled / requested
  let initialSearchContext = '';
  const searchDecision =
    params.searchService && params.mode !== 'verify_preview'
      ? needsWebSearch(params.instruction, params.searchMode || 'auto')
      : { shouldSearch: false };

  if (searchDecision.shouldSearch && params.searchService) {
    const initialQuery = params.instruction.trim().slice(0, 180);
    emit({
      type: 'search_start',
      queries: [initialQuery],
      phase: 'Searching live web sources...',
    });

    try {
      const resSearch = await params.searchService.search({
        rawConfig: params.searchConfig,
        queries: [initialQuery],
        maxRequestsInTurn: MAX_SEARCH_REQUESTS_PER_INTERACTION,
        signal: params.signal,
        fetchImpl: params.searchFetchImpl,
        skipDnsLookup: params.skipDnsLookup,
      });
      searchOutcome = resSearch.outcome;
      searchRequestsUsed = resSearch.requestsUsed;
      emit({
        type: 'search_results',
        queries: searchOutcome.queries,
        sources: searchOutcome.sources,
        warning: searchOutcome.warning,
      });
      initialSearchContext = formatRetrievedSourcesForPrompt({
        sources: searchOutcome.sources,
        queries: searchOutcome.queries,
        allowFollowUpSearch: searchRequestsUsed < MAX_SEARCH_REQUESTS_PER_INTERACTION,
        remainingSearchBudget: Math.max(0, MAX_SEARCH_REQUESTS_PER_INTERACTION - searchRequestsUsed),
      });
    } catch (err) {
      if (err instanceof WebSearchError && err.code === 'CANCELLED') throw err;
      if (params.signal.aborted) throw err;
      const errMsg =
        err instanceof WebSearchError
          ? err.message
          : sanitizeErrorMessage(err) || 'Web search failed.';
      searchOutcome = {
        status: 'failed',
        queries: [initialQuery],
        sources: [],
        error: errMsg,
        searchedAt: new Date().toISOString(),
        providerName: params.searchConfig?.name,
      };
      emit({ type: 'search_error', queries: [initialQuery], error: errMsg });
      initialSearchContext = formatSearchFailureForPrompt(errMsg);
    }
  }

  // Discover connected MCP server tools upfront (genuine live discovery only, skipping failed servers honestly)
  const mcpBindings = new Map<string, ConnectedMcpToolBinding>();
  const mcpToolDefs: ByokToolDefinition[] = [];
  const enabledMcpServers = (params.mcpServers || []).filter((s) => s.enabled);

  if (enabledMcpServers.length > 0) {
    emit({ type: 'phase', phase: `Checking ${enabledMcpServers.length} connected MCP server(s)...` });
    for (let idx = 0; idx < enabledMcpServers.length; idx++) {
      const server = enabledMcpServers[idx];
      const cred = params.mcpCredentials?.[server.id];
      if (server.authType !== 'none' && !cred?.accessToken?.trim()) {
        continue;
      }
      try {
        const discovery = await connectAndDiscoverMcpTools({
          server,
          credential: cred,
          options: {
            fetchImpl: params.mcpFetchImpl,
            skipDnsLookup: params.skipDnsLookup,
            lookupFn: params.lookupFn,
            signal: params.signal,
            onCredentialUpdated: params.onMcpCredentialUpdated,
          },
        });
        for (const tool of discovery.tools.slice(0, 20)) {
          const safeTool = tool.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
          const qualified = `mcp_${idx}_${safeTool}`;
          mcpBindings.set(qualified, {
            qualifiedName: qualified,
            server,
            credential: cred,
            tool,
          });
          mcpToolDefs.push({
            type: 'function',
            function: {
              name: qualified,
              description: `[MCP: ${server.name}] ${tool.description || tool.name}`,
              parameters:
                tool.inputSchema && typeof tool.inputSchema === 'object'
                  ? tool.inputSchema
                  : { type: 'object', properties: {} },
            },
          });
        }
      } catch (err) {
        emit({
          type: 'tool_result',
          toolName: `mcp:${server.name}`,
          status: 'error',
          summary: sanitizeMcpError(err),
        });
      }
    }
  }

  const allowWebSearch = Boolean(params.searchService && params.searchMode !== 'off');
  const allowPreviewInspect = Boolean(
    params.enablePreviewInspection ?? params.inspectPreviewImpl ?? !params.aiFetchImpl,
  );
  const allTools: ByokToolDefinition[] = [
    ...buildCoreTools(allowWebSearch, allowPreviewInspect),
    ...mcpToolDefs.slice(0, 32),
  ];

  const mcpPromptHint =
    mcpToolDefs.length > 0
      ? `\n\nCONNECTED EXTERNAL MCP TOOLS (${mcpToolDefs.length}):\n${Array.from(mcpBindings.values())
          .map((b) => `- ${b.qualifiedName} (${b.server.name}): ${b.tool.description || b.tool.name}`)
          .join('\n')}`
      : '';

  const messages: ByokChatMessage[] = [
    { role: 'system', content: `${MIST_AGENT_SYSTEM_PROMPT}${mcpPromptHint}` },
    { role: 'user', content: buildInitialUserMessage(params, files, initialSearchContext) },
  ];

  let finalProjectName = params.projectName || '';
  let finalDescription = '';
  let finalSummary = '';
  let usedToolsFallbackMode = false;
  const readCache = new Set<string>();
  const startedWallAt = Date.now();
  const telemetry: BuilderTelemetrySummary = {
    provider: params.config.name?.trim() || params.config.provider || 'BYOK',
    modelId: params.config.model,
    wallClockMs: 0,
    modelExecutionMs: 0,
    providerWaitMs: 0,
    retryWaitMs: 0,
    succeededRequests: 0,
    failedRequests: 0,
    rateLimitHits: 0,
    invalidRequestErrors: 0,
    quotaExhausted: false,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    toolCalls: 0,
    changedFilesCount: 0,
    compactionCount: 0,
  };
  let checkpointFiles: ProjectFile[] = files.length > 0 ? [...files] : [];
  let failureDiagnosis: string | undefined;
  let lastPreviewInspection: PreviewInspectionResult | undefined;
  let lastInspectedSignature = '';
  let lastVerificationReportFromCheck: VerificationSummaryReport | undefined;
  let firstAttemptReport: VerificationSummaryReport | undefined;

  const computeFilesSignature = (list: ProjectFile[]) =>
    list.map((f) => `${f.path}:${f.content.length}`).join('|');

  const inspectPreviewFn =
    params.inspectPreviewImpl || (allowPreviewInspect ? inspectRenderedPreviewInBrowser : null);

  const runLiveChromeAndRequirementCheck = async (clickSelector?: string): Promise<{
    inspection?: PreviewInspectionResult;
    report: VerificationSummaryReport;
  }> => {
    const curSig = `${computeFilesSignature(files)}#${Boolean(lastBuildResult && lastBuildResult.exitCode === 0 && !dirtySinceLastBuild)}#${clickSelector || ''}`;
    if (curSig === lastInspectedSignature && lastVerificationReportFromCheck) {
      return { inspection: lastPreviewInspection, report: lastVerificationReportFromCheck };
    }
    let inspection: PreviewInspectionResult | undefined;
    let bundleErr: string | null = null;
    if (inspectPreviewFn && files.length > 0) {
      emit({ type: 'phase', phase: 'Rendering & testing live app in headless Chrome WebGL...' });
      const bundled = await params.runBundle(files);
      bundleErr = bundled.bundleError;
      if (!bundled.bundleError && bundled.html) {
        inspection = await inspectPreviewFn(bundled.html, clickSelector ? { clickSelector } : undefined);
        lastPreviewInspection = inspection;
        if (inspection.screenshotDataUrl) {
          emit({
            type: 'preview_snapshot',
            screenshotDataUrl: inspection.screenshotDataUrl,
            mobileScreenshotDataUrl: inspection.mobileScreenshotDataUrl,
            domMetrics: inspection.domMetrics,
          });
        }
      }
    }
    const report = evaluateRequirementsAndVerification({
      prompt: params.instruction,
      files,
      buildVerified: Boolean(lastBuildResult && lastBuildResult.exitCode === 0 && !dirtySinceLastBuild) && !bundleErr,
      buildError: bundleErr || (lastBuildResult && lastBuildResult.exitCode !== 0 ? lastBuildResult.stderr || lastBuildResult.stdout : undefined),
      previewHealth: inspection?.domMetrics,
      interactiveGameplay: inspection?.interactiveGameplay,
      telemetry: { ...telemetry, changedFilesCount: changedFiles.size, wallClockMs: Date.now() - startedWallAt },
    });
    lastInspectedSignature = curSig;
    lastVerificationReportFromCheck = report;
    return { inspection, report };
  };

  const recordFilesFromParsedJson = (parsed: Record<string, unknown>) => {
    if (typeof parsed.projectName === 'string' && parsed.projectName.trim()) {
      finalProjectName = parsed.projectName.trim().slice(0, 120);
    }
    if (typeof parsed.description === 'string' && parsed.description.trim()) {
      finalDescription = parsed.description.trim().slice(0, 500);
    }
    if (typeof parsed.summary === 'string' && parsed.summary.trim()) {
      finalSummary = parsed.summary.trim();
    }
    if (Array.isArray(parsed.files) && parsed.files.length > 0) {
      const incoming = parsed.files
        .filter((f): f is { path: string; content: string; language?: ProjectFile['language'] } =>
          Boolean(f && typeof f === 'object' && typeof (f as any).path === 'string' && typeof (f as any).content === 'string'),
        )
        .map((f) => {
          const clean = normalizeProjectFilePath(f.path);
          changedFiles.add(clean);
          dirtySinceLastBuild = true;
          emit({ type: 'file_done', path: clean });
          return { path: clean, language: f.language, content: f.content };
        });
      if (incoming.length > 0) {
        files = validateProjectFilesPayload(mergeProjectFiles(files, incoming));
      }
    }
  };

  const executeSingleTool = async (call: ByokToolCall): Promise<string> => {
    let args: Record<string, unknown> = {};
    try {
      args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
    } catch {
      return JSON.stringify({ ok: false, error: 'Invalid JSON arguments passed to tool.' });
    }

    const toolId = createSafeId('tool');
    const startedAt = new Date().toISOString();
    const binding = mcpBindings.get(call.function.name);
    const displayToolName = binding ? `${binding.server.name}:${binding.tool.name}` : call.function.name;

    const activity: AgentToolActivity = {
      id: toolId,
      toolName: displayToolName,
      serverName: binding?.server.name,
      status: 'running',
      startedAt,
    };
    toolActivities.push(activity);
    emit({ type: 'tool_start', activity });

    const finishActivity = (status: AgentToolActivity['status'], summary: string) => {
      activity.status = status;
      activity.summary = summary.slice(0, 240);
      activity.finishedAt = new Date().toISOString();
      emit({ type: 'tool_result', activity });
    };

    try {
      switch (call.function.name) {
        case 'list_files': {
          const listing = files.map((f) => ({
            path: f.path,
            language: f.language,
            lines: f.content.split('\n').length,
            bytes: f.content.length,
          }));
          finishActivity('done', `Listed ${listing.length} file(s)`);
          return JSON.stringify({ ok: true, files: listing });
        }

        case 'read_file': {
          const rawPath = typeof args.path === 'string' ? normalizeProjectFilePath(args.path) : '';
          const match = files.find((f) => f.path.toLowerCase() === rawPath.toLowerCase());
          if (!match) {
            finishActivity('error', `Not found: ${rawPath}`);
            return JSON.stringify({ ok: false, error: `File "${rawPath}" does not exist.` });
          }
          const lines = match.content.split('\n');
          const start = typeof args.startLine === 'number' && args.startLine > 0 ? Math.floor(args.startLine) : 1;
          const end =
            typeof args.endLine === 'number' && args.endLine >= start
              ? Math.min(lines.length, Math.floor(args.endLine))
              : Math.min(lines.length, start + 299);
          const cacheKey = `${match.path.toLowerCase()}:${start}:${end}`;
          if (readCache.has(cacheKey)) {
            finishActivity('done', `Cached read ${match.path} (${start}-${end})`);
            return JSON.stringify({
              ok: true,
              cachedUnchanged: true,
              path: match.path,
              totalLines: lines.length,
              note: 'File is unchanged since your earlier read in this session. Edit directly or read a different line range.',
            });
          }
          readCache.add(cacheKey);
          const snippet = lines
            .slice(start - 1, end)
            .map((line, i) => `${start + i}: ${line}`)
            .join('\n');
          finishActivity('done', `Read ${match.path} (${start}-${end})`);
          return JSON.stringify({ ok: true, path: match.path, totalLines: lines.length, content: snippet });
        }

        case 'search_files': {
          const patternStr = typeof args.pattern === 'string' ? args.pattern : '';
          const pathFilter = typeof args.pathFilter === 'string' ? args.pathFilter.toLowerCase() : '';
          if (!patternStr) {
            finishActivity('error', 'Empty search pattern');
            return JSON.stringify({ ok: false, error: 'pattern is required' });
          }
          let re: RegExp;
          try {
            re = new RegExp(patternStr, 'i');
          } catch {
            re = new RegExp(patternStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
          }
          const hits: Array<{ path: string; line: number; text: string }> = [];
          for (const f of files) {
            if (pathFilter && !f.path.toLowerCase().includes(pathFilter)) continue;
            const lines = f.content.split('\n');
            for (let i = 0; i < lines.length; i++) {
              if (re.test(lines[i])) {
                hits.push({ path: f.path, line: i + 1, text: lines[i].trim().slice(0, 180) });
                if (hits.length >= 60) break;
              }
            }
            if (hits.length >= 60) break;
          }
          finishActivity('done', `${hits.length} match(es) for "${patternStr}"`);
          return JSON.stringify({ ok: true, matches: hits });
        }

        case 'write_file': {
          const filePath = typeof args.path === 'string' ? args.path : '';
          const content = typeof args.content === 'string' ? args.content : '';
          if (!filePath.trim()) {
            finishActivity('error', 'Missing file path');
            return JSON.stringify({ ok: false, error: 'path is required' });
          }
          emit({
            type: 'file_start',
            path: normalizeProjectFilePath(filePath),
            completedFiles: Array.from(changedFiles),
          });
          const res = applyVfsWriteFile({ files, path: filePath, content });
          files = res.files;
          checkpointFiles = [...files];
          readCache.clear();
          changedFiles.add(res.changedPath);
          dirtySinceLastBuild = true;
          emit({ type: 'file_done', path: res.changedPath });
          finishActivity('done', `Wrote ${res.changedPath} (${content.length} chars)`);
          return JSON.stringify({ ok: true, path: res.changedPath, bytes: content.length });
        }

        case 'write_files': {
          const rawBatch = Array.isArray(args.files)
            ? (args.files as Array<{ path?: unknown; content?: unknown }>)
            : [];
          if (rawBatch.length === 0) {
            finishActivity('error', 'Empty write_files batch');
            return JSON.stringify({ ok: false, error: 'files array must not be empty' });
          }
          const writtenPaths: string[] = [];
          for (const entry of rawBatch.slice(0, 20)) {
            const p = typeof entry?.path === 'string' ? entry.path : '';
            const c = typeof entry?.content === 'string' ? entry.content : '';
            if (!p.trim()) continue;
            const norm = normalizeProjectFilePath(p);
            emit({ type: 'file_start', path: norm, completedFiles: Array.from(changedFiles) });
            const res = applyVfsWriteFile({ files, path: norm, content: c });
            files = res.files;
            changedFiles.add(res.changedPath);
            writtenPaths.push(res.changedPath);
            emit({ type: 'file_done', path: res.changedPath });
          }
          if (writtenPaths.length === 0) {
            finishActivity('error', 'No valid files in write_files batch');
            return JSON.stringify({ ok: false, error: 'No valid { path, content } entries provided' });
          }
          checkpointFiles = [...files];
          readCache.clear();
          dirtySinceLastBuild = true;
          finishActivity('done', `Batch-wrote ${writtenPaths.length} file(s)`);
          return JSON.stringify({ ok: true, writtenPaths, totalFiles: files.length });
        }

        case 'edit_file': {
          const filePath = typeof args.path === 'string' ? args.path : '';
          const target = typeof args.target === 'string' ? args.target : '';
          const replacement = typeof args.replacement === 'string' ? args.replacement : '';
          emit({
            type: 'file_start',
            path: normalizeProjectFilePath(filePath),
            completedFiles: Array.from(changedFiles),
          });
          const res = applyVfsEditFile({ files, path: filePath, target, replacement });
          files = res.files;
          checkpointFiles = [...files];
          readCache.clear();
          changedFiles.add(res.changedPath);
          dirtySinceLastBuild = true;
          emit({ type: 'file_done', path: res.changedPath });
          finishActivity('done', `Edited ${res.changedPath}`);
          return JSON.stringify({ ok: true, path: res.changedPath, replacements: res.replacements });
        }

        case 'delete_file': {
          const clean = typeof args.path === 'string' ? normalizeProjectFilePath(args.path) : '';
          if (clean.toLowerCase() === 'src/app.tsx') {
            finishActivity('error', 'Cannot delete root src/App.tsx');
            return JSON.stringify({ ok: false, error: 'Cannot delete root entry src/App.tsx' });
          }
          const beforeLen = files.length;
          files = files.filter((f) => f.path.toLowerCase() !== clean.toLowerCase());
          if (files.length === beforeLen) {
            finishActivity('error', `Not found: ${clean}`);
            return JSON.stringify({ ok: false, error: `File "${clean}" not found.` });
          }
          checkpointFiles = [...files];
          readCache.clear();
          changedFiles.add(clean);
          dirtySinceLastBuild = true;
          finishActivity('done', `Deleted ${clean}`);
          return JSON.stringify({ ok: true, deleted: clean });
        }

        case 'inspect_preview': {
          if (dirtySinceLastBuild || lastBuildResult === null) {
            const buildFirst = await executeSandboxTerminalCommand({
              files,
              command: 'build',
              source: 'agent',
              runBundle: params.runBundle,
            });
            terminalEntries.push(buildFirst);
            emit({ type: 'terminal_output', entry: buildFirst });
            lastBuildResult = { exitCode: buildFirst.exitCode, stdout: buildFirst.stdout, stderr: buildFirst.stderr };
            if (buildFirst.exitCode === 0) dirtySinceLastBuild = false;
            else {
              finishActivity('error', 'Build failed prior to browser preview');
              return JSON.stringify({ ok: false, buildError: buildFirst.stderr || buildFirst.stdout });
            }
          }
          const clickSel = typeof args.clickSelector === 'string' ? args.clickSelector : undefined;
          const { inspection, report } = await runLiveChromeAndRequirementCheck(clickSel);
          finishActivity(
            report.verifiedClean ? 'done' : 'error',
            report.verifiedClean ? 'Chrome & requirement audit clean' : `${report.remainingIssues.length} remaining issue(s)`,
          );
          return JSON.stringify({
            ok: report.verifiedClean,
            buildStatus: report.buildStatus,
            visualStatus: report.visualStatus,
            functionalStatus: report.functionalStatus,
            deadFiles: report.deadFiles,
            remainingIssues: report.remainingIssues,
            requirements: report.requirements.map((r) => ({ id: r.id, status: r.status, actualResult: r.actualResult })),
            inspectionAvailable: Boolean(inspection?.available),
            domMetrics: inspection?.domMetrics
              ? {
                  meanLuminance: inspection.domMetrics.meanLuminance,
                  nearBlackRatio: inspection.domMetrics.nearBlackRatio,
                  hudContrastOk: inspection.domMetrics.hudContrastOk,
                  reticleCentered: inspection.domMetrics.reticleCentered,
                  canvasFrameDelta: inspection.domMetrics.canvasFrameDelta,
                  mobileLandscapeOverflowPx: inspection.domMetrics.mobileLandscapeOverflowPx,
                }
              : undefined,
          });
        }

        case 'run_terminal': {
          const command = typeof args.command === 'string' && args.command.trim() ? args.command.trim() : 'build';
          emit({ type: 'phase', phase: `Running Mist terminal: ${command}` });
          const termRes = await executeSandboxTerminalCommand({
            files,
            command,
            source: 'agent',
            runBundle: params.runBundle,
          });
          terminalEntries.push(termRes);
          emit({ type: 'terminal_output', entry: termRes });

          const lowerCmd = command.toLowerCase();
          if (lowerCmd === 'build' || lowerCmd === 'verify' || lowerCmd === 'npm run build') {
            lastBuildResult = { exitCode: termRes.exitCode, stdout: termRes.stdout, stderr: termRes.stderr };
            if (termRes.exitCode === 0) {
              dirtySinceLastBuild = false;
            }
          }

          finishActivity(
            termRes.exitCode === 0 ? 'done' : 'error',
            `${command} (exit ${termRes.exitCode}, ${termRes.durationMs}ms)`,
          );
          return JSON.stringify({
            ok: termRes.exitCode === 0,
            exitCode: termRes.exitCode,
            stdout: termRes.stdout,
            stderr: termRes.stderr,
          });
        }

        case 'web_search': {
          const query = typeof args.query === 'string' ? args.query.trim() : '';
          if (!query || !params.searchService) {
            finishActivity('error', 'Search query empty or service unavailable');
            return JSON.stringify({ ok: false, error: 'Search query is required.' });
          }
          if (searchRequestsUsed >= MAX_SEARCH_REQUESTS_PER_INTERACTION) {
            finishActivity('error', 'Search budget exhausted');
            return JSON.stringify({ ok: false, error: 'Per-turn web search budget reached.' });
          }
          emit({ type: 'search_start', queries: [query], phase: `Searching web: "${query}"...` });
          try {
            const searchRes = await params.searchService.search({
              rawConfig: params.searchConfig,
              queries: [query],
              existingSources: searchOutcome.sources,
              maxRequestsInTurn: MAX_SEARCH_REQUESTS_PER_INTERACTION,
              usedRequestsSoFar: searchRequestsUsed,
              signal: params.signal,
              fetchImpl: params.searchFetchImpl,
              skipDnsLookup: params.skipDnsLookup,
            });
            searchRequestsUsed = searchRes.requestsUsed;
            searchOutcome = {
              ...searchRes.outcome,
              queries: Array.from(new Set([...searchOutcome.queries, ...searchRes.outcome.queries])),
            };
            emit({
              type: 'search_results',
              queries: searchOutcome.queries,
              sources: searchOutcome.sources,
              warning: searchOutcome.warning,
            });
            finishActivity('done', `Found ${searchOutcome.sources.length} source(s)`);
            return formatRetrievedSourcesForPrompt({
              sources: searchOutcome.sources,
              queries: searchOutcome.queries,
              allowFollowUpSearch: searchRequestsUsed < MAX_SEARCH_REQUESTS_PER_INTERACTION,
              remainingSearchBudget: MAX_SEARCH_REQUESTS_PER_INTERACTION - searchRequestsUsed,
            });
          } catch (err) {
            if (err instanceof WebSearchError && err.code === 'CANCELLED') throw err;
            const msg = err instanceof WebSearchError ? err.message : sanitizeErrorMessage(err);
            emit({ type: 'search_error', queries: [query], error: msg });
            finishActivity('error', msg);
            return JSON.stringify({ ok: false, error: msg });
          }
        }

        default: {
          if (!binding) {
            finishActivity('error', `Unknown tool ${call.function.name}`);
            return JSON.stringify({ ok: false, error: `Unknown tool "${call.function.name}"` });
          }

          const sensitivity = classifyMcpToolSensitivity(binding.tool);
          if (sensitivity.sensitive) {
            if (!params.requestMcpApproval) {
              finishActivity('error', 'Approval handler unavailable for sensitive MCP action');
              return JSON.stringify({
                ok: false,
                error: `External tool "${binding.tool.name}" on "${binding.server.name}" requires explicit user approval (${sensitivity.reason}).`,
              });
            }
            const approvalReq: McpApprovalRequest = {
              approvalId: createSafeId('mcp_apr'),
              serverId: binding.server.id,
              serverName: binding.server.name,
              toolName: binding.tool.name,
              description: binding.tool.description,
              arguments: args,
              reason: sensitivity.reason,
            };
            activity.status = 'awaiting_approval';
            activity.summary = `Awaiting approval for ${binding.tool.name}`;
            emit({ type: 'approval_required', approval: approvalReq, activity });

            const approved = await params.requestMcpApproval(approvalReq);
            if (!approved) {
              finishActivity('error', `User declined ${binding.tool.name}`);
              return JSON.stringify({
                ok: false,
                rejectedByUser: true,
                error: `User declined executing "${binding.tool.name}" on "${binding.server.name}". Do not retry unless the user asks again.`,
              });
            }
          }

          const mcpResult = await invokeMcpServerTool({
            server: binding.server,
            credential: binding.credential,
            toolName: binding.tool.name,
            args,
            options: {
              fetchImpl: params.mcpFetchImpl,
              skipDnsLookup: params.skipDnsLookup,
              lookupFn: params.lookupFn,
              signal: params.signal,
              onCredentialUpdated: params.onMcpCredentialUpdated,
            },
          });
          finishActivity(
            mcpResult.isError ? 'error' : 'done',
            `${binding.tool.name} (${mcpResult.isError ? 'error' : 'ok'})`,
          );
          return JSON.stringify({
            ok: !mcpResult.isError,
            server: binding.server.name,
            tool: binding.tool.name,
            result: mcpResult.text,
          });
        }
      }
    } catch (err) {
      if (params.signal.aborted) throw err;
      const msg = sanitizeErrorMessage(err);
      finishActivity('error', msg);
      return JSON.stringify({ ok: false, error: msg });
    }
  };

  const recordTurnTelemetry = (t?: {
    providerWaitMs: number;
    retryWaitMs: number;
    attempts: number;
    rateLimitHit: boolean;
    quotaExhausted: boolean;
    errorCategory?: string | null;
    succeeded: boolean;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    totalTokens: number;
  }) => {
    if (!t) return;
    telemetry.providerWaitMs += t.providerWaitMs;
    telemetry.retryWaitMs += t.retryWaitMs;
    if (t.succeeded) telemetry.succeededRequests += 1;
    else telemetry.failedRequests += 1;
    if (t.rateLimitHit) telemetry.rateLimitHits += 1;
    if (t.errorCategory === 'invalid_request') telemetry.invalidRequestErrors += 1;
    if (t.quotaExhausted) telemetry.quotaExhausted = true;
    telemetry.inputTokens += t.inputTokens;
    telemetry.cachedInputTokens += t.cachedInputTokens;
    telemetry.outputTokens += t.outputTokens;
    telemetry.totalTokens += t.totalTokens;
  };

  for (let iteration = 1; iteration <= maxIterations; iteration++) {
    if (params.signal.aborted) {
      throw new Error('Request cancelled.');
    }

    emit({
      type: 'phase',
      phase:
        iteration === 1
          ? `Agent planning with ${params.config.name || params.config.provider} (${params.config.model})...`
          : `Agent step ${iteration}/${maxIterations}...`,
      iteration,
      maxIterations,
    });

    const preLen = messages.length;
    const preparedMessages = compactAgentMessages(messages, {
      maxMessages: 22,
      maxApproxChars: 72_000,
      keepRecentGroups: 2,
    });
    if (preparedMessages.length < preLen) {
      telemetry.compactionCount += 1;
      messages.splice(0, messages.length, ...preparedMessages);
    }

    let turn;
    try {
      turn = await callByokAgentTurn({
        config: params.config,
        messages,
        tools: usedToolsFallbackMode ? undefined : allTools,
        toolChoice: 'auto',
        jsonMode: usedToolsFallbackMode,
        temperature: 0.25,
        maxTokens: 12288,
        maxRetries: params.retryOptions?.maxRetries,
        baseRetryDelayMs: params.retryOptions?.baseRetryDelayMs,
        maxRetryDelayMs: params.retryOptions?.maxRetryDelayMs,
        signal: params.signal,
        fetchImpl: params.aiFetchImpl,
        skipDnsLookup: params.skipDnsLookup,
      });
      recordTurnTelemetry(turn.telemetry);
    } catch (err) {
      if (err instanceof ProviderHttpError && err.telemetry) {
        recordTurnTelemetry(err.telemetry);
      } else {
        telemetry.failedRequests += 1;
      }
      // If a multimodal vision turn fails with 400 on a non-vision model, degrade cleanly to text-only telemetry once!
      const msg = err instanceof Error ? err.message : '';
      const firstUser = messages[1];
      if (
        iteration === 1 &&
        Array.isArray(firstUser?.content) &&
        /400|image|vision|multimodal/i.test(msg)
      ) {
        const textOnly = firstUser.content
          .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
          .map((p) => p.text)
          .join('\n');
        messages[1] = {
          role: 'user',
          content: `${textOnly}\n\n[Note: Active model rejected image attachments; using DOM & console telemetry only.]`,
        };
        try {
          turn = await callByokAgentTurn({
            config: params.config,
            messages,
            tools: usedToolsFallbackMode ? undefined : allTools,
            toolChoice: 'auto',
            jsonMode: usedToolsFallbackMode,
            temperature: 0.25,
            maxTokens: 12288,
            maxRetries: params.retryOptions?.maxRetries,
            baseRetryDelayMs: params.retryOptions?.baseRetryDelayMs,
            maxRetryDelayMs: params.retryOptions?.maxRetryDelayMs,
            signal: params.signal,
            fetchImpl: params.aiFetchImpl,
            skipDnsLookup: params.skipDnsLookup,
          });
          recordTurnTelemetry(turn.telemetry);
        } catch (retryErr) {
          if (retryErr instanceof ProviderHttpError && retryErr.telemetry) {
            recordTurnTelemetry(retryErr.telemetry);
          } else {
            telemetry.failedRequests += 1;
          }
          if (checkpointFiles.length > 0 && params.mode !== 'generate' ? true : changedFiles.size > 0) {
            files = checkpointFiles;
            failureDiagnosis = retryErr instanceof Error ? retryErr.message : String(retryErr);
            break;
          }
          throw retryErr;
        }
      } else if (changedFiles.size > 0 && checkpointFiles.length > 0) {
        // Recover partial checkpoint instead of discarding written files if rate-limit/quota hits mid-loop!
        files = checkpointFiles;
        failureDiagnosis =
          err instanceof ProviderHttpError && err.category === 'quota_exhausted'
            ? `Provider quota exhausted mid-run (checkpoint preserved): ${msg}`
            : `Upstream provider interrupted (${msg}) — preserved ${checkpointFiles.length} checkpointed file(s).`;
        emit({ type: 'phase', phase: failureDiagnosis });
        break;
      } else {
        throw err;
      }
    }

    if (turn.toolsUnsupported) {
      usedToolsFallbackMode = true;
    }

    if (turn.toolCalls.length > 0) {
      messages.push({
        role: 'assistant',
        content: turn.text || null,
        tool_calls: turn.toolCalls,
        ...(turn.assistantExtraContent !== undefined ? { extra_content: turn.assistantExtraContent } : {}),
      });

      let inspectRanInTurn = false;
      for (const call of turn.toolCalls) {
        telemetry.toolCalls += 1;
        if (call.function.name === 'inspect_preview') inspectRanInTurn = true;
        const toolOutput = await executeSingleTool(call);
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          name: call.function.name,
          content: toolOutput,
        });
      }
      if (inspectRanInTurn && lastPreviewInspection?.screenshotDataUrl && iteration < maxIterations) {
        messages.push({
          role: 'user',
          content: buildMultimodalScreenshotParts(
            'Attached are the actual desktop (1280x800) and mobile (844x390) screenshots rendered by Chrome for your `inspect_preview` call. Visually inspect contrast, text legibility, layout overlaps, ground/scene composition, and interactive controls; fix anything defective or incomplete.',
            lastPreviewInspection,
          ),
        });
      }
      continue;
    }

    // Model ended without tool calls
    const parsedFinal = extractJsonObjectSafe(turn.text);

    // Support search_more follow-up protocol for models without native tool calling
    if (
      parsedFinal?.action === 'search_more' &&
      Array.isArray(parsedFinal.queries) &&
      parsedFinal.queries.length > 0 &&
      params.searchService &&
      searchOutcome.status !== 'failed' &&
      searchRequestsUsed < MAX_SEARCH_REQUESTS_PER_INTERACTION &&
      iteration < maxIterations
    ) {
      const followUpQueries = parsedFinal.queries
        .map((q) => (typeof q === 'string' ? q.trim() : ''))
        .filter(Boolean)
        .slice(0, MAX_SEARCH_REQUESTS_PER_INTERACTION - searchRequestsUsed);
      if (followUpQueries.length > 0) {
        emit({
          type: 'search_start',
          queries: followUpQueries,
          phase: 'Running follow-up web research...',
        });
        try {
          const followUpRes = await params.searchService.search({
            rawConfig: params.searchConfig,
            queries: followUpQueries,
            existingSources: searchOutcome.sources,
            maxRequestsInTurn: MAX_SEARCH_REQUESTS_PER_INTERACTION,
            usedRequestsSoFar: searchRequestsUsed,
            signal: params.signal,
            fetchImpl: params.searchFetchImpl,
            skipDnsLookup: params.skipDnsLookup,
          });
          searchRequestsUsed = followUpRes.requestsUsed;
          searchOutcome = {
            ...followUpRes.outcome,
            queries: Array.from(new Set([...searchOutcome.queries, ...followUpRes.outcome.queries])),
          };
          emit({
            type: 'search_results',
            queries: searchOutcome.queries,
            sources: searchOutcome.sources,
            warning: searchOutcome.warning,
          });
          const followContext = formatRetrievedSourcesForPrompt({
            sources: searchOutcome.sources,
            queries: searchOutcome.queries,
            allowFollowUpSearch: false,
            remainingSearchBudget: 0,
          });
          messages[1] = {
            role: 'user',
            content: buildInitialUserMessage(params, files, followContext),
          };
          continue;
        } catch (err) {
          if (err instanceof WebSearchError && err.code === 'CANCELLED') throw err;
          if (params.signal.aborted) throw err;
        }
      }
    }

    if (parsedFinal) {
      recordFilesFromParsedJson(parsedFinal);
    } else if (turn.text.trim()) {
      finalSummary = turn.text.trim();
    }

    // If zero files exist on a 'generate' call and no JSON files were returned, run a single-pass JSON repair
    if (params.mode === 'generate' && files.length === 0) {
      const repaired = await callByokCompletionRaw({
        config: params.config,
        messages: [
          {
            role: 'system',
            content:
              'You are a strict JSON repair formatter. Extract and return ONLY valid JSON preserving every file path and code content faithfully without adding placeholders.',
          },
          {
            role: 'user',
            content: `Convert/repair this output into valid JSON strictly matching { "projectName"?, "description"?, "summary": string, "files": [{ "path": string, "language": string, "content": string }] }:\n\n${turn.text.slice(0, 28000)}`,
          },
        ],
        jsonMode: true,
        maxTokens: 12288,
        signal: params.signal,
        fetchImpl: params.aiFetchImpl,
        skipDnsLookup: params.skipDnsLookup,
      });
      const repairedObj = extractJsonObjectSafe(repaired);
      if (repairedObj) {
        recordFilesFromParsedJson(repairedObj);
      }
    }

    // Ensure every generated/edited project passes real sandbox TypeScript + esbuild compilation BEFORE completing!
    if ((dirtySinceLastBuild || lastBuildResult === null) && files.length > 0) {
      emit({ type: 'phase', phase: 'Verifying TypeScript & production build in Mist sandbox...' });
      const verifyTerm = await executeSandboxTerminalCommand({
        files,
        command: 'build',
        source: 'auto_verify',
        runBundle: params.runBundle,
      });
      terminalEntries.push(verifyTerm);
      emit({ type: 'terminal_output', entry: verifyTerm });
      lastBuildResult = { exitCode: verifyTerm.exitCode, stdout: verifyTerm.stdout, stderr: verifyTerm.stderr };
      if (verifyTerm.exitCode === 0) {
        dirtySinceLastBuild = false;
      }
    }

    if (lastBuildResult && lastBuildResult.exitCode !== 0 && iteration < maxIterations) {
      emit({ type: 'phase', phase: `Fixing build errors detected in Mist sandbox (step ${iteration + 1})...` });
      messages.push({ role: 'assistant', content: turn.text || 'Attempting verification.' });
      messages.push({
        role: 'user',
        content: `The Mist sandbox build failed with exit code ${lastBuildResult.exitCode}. Fix ALL reported errors using \`edit_file\` or \`write_file\` and run \`run_terminal({ "command": "build" })\`:\n\n${lastBuildResult.stderr || lastBuildResult.stdout}`,
      });
      continue;
    }

    // Run Chrome WebGL + requirement reachability audit on built workspace before accepting completion!
    if (
      files.length > 0 &&
      lastBuildResult?.exitCode === 0 &&
      !dirtySinceLastBuild &&
      (allowPreviewInspect || params.mode === 'generate')
    ) {
      const checkRes = await runLiveChromeAndRequirementCheck();
      if (!firstAttemptReport) {
        firstAttemptReport = checkRes.report;
      }
      const hasActionableDefect =
        checkRes.report.deadFiles.length > 0 ||
        checkRes.report.requirements.some(
          (r) => r.status === 'Not implemented' || r.status === 'Partially implemented',
        ) ||
        (Boolean(inspectPreviewFn) && !checkRes.report.verifiedClean);
      if (hasActionableDefect && iteration < maxIterations && !telemetry.quotaExhausted) {
        emit({
          type: 'phase',
          phase: `Repairing ${checkRes.report.remainingIssues.length} detected runtime/visual/requirement defect(s) (with screenshot inspection)...`,
        });
        messages.push({ role: 'assistant', content: turn.text || 'Completed initial build.' });
        const repairPrompt = `Mist's automated Chrome WebGL & requirement verification rejected "verifiedClean" due to these REAL defects:\n- ${checkRes.report.remainingIssues.join('\n- ')}\n\nInspect the attached rendered desktop/mobile screenshot(s) carefully. Fix EVERY remaining requirement, dead/unimported file (${checkRes.report.deadFiles.join(', ') || 'none'}), visual composition / missing ground / camera wall spawn / overlapping button / dark contrast defect cleanly using \`write_files\` / \`edit_file\`, then run \`run_terminal({ "command": "build" })\` before finishing.`;
        messages.push({
          role: 'user',
          content: buildMultimodalScreenshotParts(repairPrompt, checkRes.inspection),
        });
        continue;
      }
    }

    break;
  }

  // Ensure root src/index.css exists
  if (files.length > 0 && !files.some((f) => f.path.toLowerCase() === 'src/index.css')) {
    const cssAdd = applyVfsWriteFile({
      files,
      path: 'src/index.css',
      content: '@import "tailwindcss";\n',
    });
    files = cssAdd.files;
  }

  // Re-verify sandbox build if files changed or checkpoint recovered without final build
  if ((dirtySinceLastBuild || lastBuildResult === null) && files.length > 0) {
    emit({ type: 'phase', phase: 'Running final sandbox build verification...' });
    const postRecoverTerm = await executeSandboxTerminalCommand({
      files,
      command: 'build',
      source: 'auto_verify',
      runBundle: params.runBundle,
    });
    terminalEntries.push(postRecoverTerm);
    emit({ type: 'terminal_output', entry: postRecoverTerm });
    lastBuildResult = { exitCode: postRecoverTerm.exitCode, stdout: postRecoverTerm.stdout, stderr: postRecoverTerm.stderr };
    if (postRecoverTerm.exitCode === 0) {
      dirtySinceLastBuild = false;
    }
  }

  const buildVerified = Boolean(lastBuildResult && lastBuildResult.exitCode === 0 && !dirtySinceLastBuild);
  const buildError =
    lastBuildResult && lastBuildResult.exitCode !== 0
      ? redactSecrets(lastBuildResult.stderr || lastBuildResult.stdout)
      : undefined;

  telemetry.wallClockMs = Date.now() - startedWallAt;
  telemetry.modelExecutionMs = Math.max(0, telemetry.providerWaitMs);
  telemetry.changedFilesCount = changedFiles.size;

  const finalCheck = files.length > 0
    ? await runLiveChromeAndRequirementCheck()
    : {
        report: evaluateRequirementsAndVerification({
          prompt: params.instruction,
          files,
          buildVerified,
          buildError,
          telemetry,
        }),
      };

  const finalVerificationReport = finalCheck.report;

  const activeSources = searchOutcome.status === 'performed' ? searchOutcome.sources : [];
  let cleanSummary =
    finalSummary ||
    (changedFiles.size > 0
      ? `Updated ${changedFiles.size} file${changedFiles.size === 1 ? '' : 's'} (${Array.from(changedFiles).join(', ')}).`
      : 'Completed analysis.');

  if (failureDiagnosis) {
    cleanSummary = `${cleanSummary}\n\nInterrupt note: ${failureDiagnosis}`;
  }
  if (!finalVerificationReport.verifiedClean && finalVerificationReport.remainingIssues.length > 0) {
    cleanSummary = `${cleanSummary}\n\nVerification findings (${finalVerificationReport.requirementCompleteness}): ${finalVerificationReport.remainingIssues.slice(0, 4).join(' | ')}`;
  } else if (buildError && !cleanSummary.includes(buildError.slice(0, 40))) {
    cleanSummary = `${cleanSummary}\n\nBuild verification note: ${buildError.slice(0, 400)}`;
  }

  const citationCheck = validateAndExtractCitations(cleanSummary, activeSources);
  cleanSummary = citationCheck.cleanedText;
  searchOutcome = {
    ...searchOutcome,
    citedIds: citationCheck.citedIds,
  };

  return {
    projectName: finalProjectName || params.projectName || 'Mist App',
    description: finalDescription,
    summary: cleanSummary,
    files: validateProjectFilesPayload(files),
    changedFiles: Array.from(changedFiles),
    toolActivities,
    terminalEntries,
    searchOutcome,
    buildVerified,
    buildError,
    telemetry,
    verificationReport: finalVerificationReport,
    firstAttemptReport: firstAttemptReport || finalVerificationReport,
    previewInspection: lastPreviewInspection,
    checkpointSaved: Boolean(failureDiagnosis && checkpointFiles.length > 0),
    failureDiagnosis,
  };
}
