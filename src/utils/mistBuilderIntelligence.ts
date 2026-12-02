import path from 'node:path';
import type {
  BuilderTelemetrySummary,
  PreviewHealthSnapshot,
  ProjectFile,
  RequirementVerificationEntry,
  RequirementVerificationStatus,
  VerificationSummaryReport,
} from '../types/mist';
import { normalizeProjectFilePath, resolveAppEntryPath } from './projectOps';

export interface PromptIntentProfile {
  domain: 'game_3d' | 'game_2d' | 'fullstack_app' | 'frontend_app';
  wants3d: boolean;
  wants2dCanvas: boolean;
  wantsAppAi: boolean;
  wantsDaylightEnvironment: boolean;
  wantsNightTheme: boolean;
  wantsMultiplayer: boolean;
  wantsBots: boolean;
  wantsMultipleMaps: boolean;
  wantsPhysics: boolean;
  wantsMovementAndCamera: boolean;
  wantsWeaponMechanics: boolean;
  wantsMobileControls: boolean;
}

export function classifyPromptIntent(prompt: string, files: ProjectFile[] = []): PromptIntentProfile {
  const p = (prompt || '').toLowerCase();
  const joinedCode = files.map((f) => `${f.path}\n${f.content.slice(0, 2000)}`).join('\n').toLowerCase();

  const explicitNight = /\b(night|midnight|dark\s+mode|noir|cyberpunk\s+night|horror|space|void|neon\s+dark|dungeon|cave|underground)\b/i.test(
    p,
  );
  const wants3d =
    (/\b(3d|three\.?js|webgl|fps|first[- ]?person|third[- ]?person|shooter|arena|open[- ]?world)\b/i.test(p) ||
      /\bfrom\s+["']three["']|\bthree\./i.test(joinedCode)) &&
    !/\b2d\b/.test(p);

  const wants2dCanvas =
    !wants3d &&
    /\b(2d|canvas|subway\s+surfer|runner|platformer|arcade|snake|tetris|pong|breakout|drawing|whiteboard|paint|sketch|particles?)\b/i.test(
      p,
    );

  const wantsAppAi = /\b(chatgpt|claude|gemini|ai\s*(assistant|chat|copilot|tutor|writer|companion|app)|chatbot|llm|conversational\s+ai|prompt\s+studio)\b/i.test(
    p,
  );

  const wantsDaylightEnvironment =
    !explicitNight &&
    (wants3d && /\b(realistic|environment|environments|terrain|outdoor|map|maps|tactical|forest|city|town|arena)\b/i.test(p));

  const wantsMultiplayer = /\b(multiplayer|websocket|ws|matchmaking|rooms?|lobby|server|online\s+players?|players?\s+join)\b/i.test(
    p,
  );
  const wantsBots = /\b(bots?|ai\s+enemies?|enemies?|opponents?|npc)\b/i.test(p);
  const wantsMultipleMaps = /\b(multiple\s+maps|various\s+maps|maps|arenas|stages|levels)\b/i.test(p);
  const wantsPhysics = /\b(physics|gravity|collision|colliders?|jump|jumping|rigid[- ]?body)\b/i.test(p);
  const wantsMovementAndCamera =
    wants3d || /\b(movement|character|camera|mouse\s*look|pointer\s*lock|wasd|controls)\b/i.test(p);
  const wantsWeaponMechanics =
    /\b(shooter|weapon|shoot|shooting|gun|ammo|reload|hit|damage|health|hp|respawn|raycast|tracer)\b/i.test(p);
  const wantsMobileControls = /\b(mobile|touch|joystick|responsive|landscape)\b/i.test(p);

  let domain: PromptIntentProfile['domain'] = 'frontend_app';
  if (wants3d) domain = 'game_3d';
  else if (wants2dCanvas) domain = 'game_2d';
  else if (wantsMultiplayer || /\b(express|database|postgres|sqlite|crud|rest\s+api|auth)\b/i.test(p)) domain = 'fullstack_app';

  return {
    domain,
    wants3d,
    wants2dCanvas,
    wantsAppAi,
    wantsDaylightEnvironment,
    wantsNightTheme: explicitNight,
    wantsMultiplayer,
    wantsBots,
    wantsMultipleMaps,
    wantsPhysics,
    wantsMovementAndCamera,
    wantsWeaponMechanics,
    wantsMobileControls,
  };
}

export function extractImportsAndExports(file: ProjectFile): {
  staticImports: string[];
  dynamicImports: string[];
  exports: string[];
} {
  const staticImports = new Set<string>();
  const dynamicImports = new Set<string>();
  const exports = new Set<string>();

  const staticRe = /^\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/gm;
  let m: RegExpExecArray | null;
  while ((m = staticRe.exec(file.content)) !== null) {
    if (m[1]) staticImports.add(m[1]);
  }

  const dynRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  while ((m = dynRe.exec(file.content)) !== null) {
    if (m[1]) dynamicImports.add(m[1]);
  }

  const expRe = /\bexport\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var|type|interface|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
  while ((m = expRe.exec(file.content)) !== null) {
    if (m[1]) exports.add(m[1]);
  }
  if (/export\s+default\b/.test(file.content) && !exports.has('default')) {
    exports.add('default');
  }

  return {
    staticImports: Array.from(staticImports),
    dynamicImports: Array.from(dynamicImports),
    exports: Array.from(exports).slice(0, 12),
  };
}

function resolveRelativeModule(importerPath: string, specifier: string, pathLookup: Map<string, string>): string | null {
  if (!specifier.startsWith('.')) {
    if (specifier.startsWith('@/')) {
      const candidate = `src/${specifier.slice(2)}`;
      return resolveCandidate(candidate, pathLookup);
    }
    return null;
  }
  const dir = path.posix.dirname(normalizeProjectFilePath(importerPath));
  const joined = path.posix.normalize(path.posix.join(dir === '.' ? '' : dir, specifier));
  return resolveCandidate(joined, pathLookup);
}

function resolveCandidate(base: string, pathLookup: Map<string, string>): string | null {
  const variants = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.jsx`,
    `${base}.css`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
    `${base}/index.js`,
  ];
  for (const v of variants) {
    const clean = normalizeProjectFilePath(v).toLowerCase();
    const hit = pathLookup.get(clean);
    if (hit) return hit;
  }
  return null;
}

export function analyzeReachabilityGraph(files: ProjectFile[]): {
  reachableClientFiles: Set<string>;
  deadCodeFiles: string[];
  serverEntryFiles: string[];
} {
  const normalized = files.map((f) => ({ ...f, path: normalizeProjectFilePath(f.path) }));
  const pathLookup = new Map<string, string>();
  const fileByPath = new Map<string, ProjectFile>();
  for (const f of normalized) {
    pathLookup.set(f.path.toLowerCase(), f.path);
    fileByPath.set(f.path, f);
  }

  const seeds: string[] = [];
  const appEntry = resolveAppEntryPath(normalized);
  if (appEntry) seeds.push(normalizeProjectFilePath(appEntry));
  for (const maybeSeed of ['src/main.tsx', 'src/main.ts', 'src/index.tsx', 'src/index.ts', 'src/index.css', 'index.html']) {
    const hit = pathLookup.get(maybeSeed);
    if (hit && !seeds.includes(hit)) seeds.push(hit);
  }

  const reachableClientFiles = new Set<string>();
  const queue = [...seeds];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (reachableClientFiles.has(cur)) continue;
    reachableClientFiles.add(cur);
    const file = fileByPath.get(cur);
    if (!file) continue;
    const { staticImports, dynamicImports } = extractImportsAndExports(file);
    for (const spec of [...staticImports, ...dynamicImports]) {
      const target = resolveRelativeModule(cur, spec, pathLookup);
      if (target && !reachableClientFiles.has(target)) {
        queue.push(target);
      }
    }
  }

  const serverEntryFiles = normalized
    .filter((f) => /^(server|api)\//i.test(f.path) && /\.(ts|js|mjs)$/i.test(f.path))
    .map((f) => f.path);

  // Any file imported by server entries counts as reachable on server
  const serverReachable = new Set<string>(serverEntryFiles);
  const sQueue = [...serverEntryFiles];
  while (sQueue.length > 0) {
    const cur = sQueue.shift()!;
    const file = fileByPath.get(cur);
    if (!file) continue;
    const { staticImports, dynamicImports } = extractImportsAndExports(file);
    for (const spec of [...staticImports, ...dynamicImports]) {
      const target = resolveRelativeModule(cur, spec, pathLookup);
      if (target && !serverReachable.has(target)) {
        serverReachable.add(target);
        sQueue.push(target);
      }
    }
  }

  const deadCodeFiles = normalized
    .filter((f) => /\.(ts|tsx|js|jsx)$/i.test(f.path))
    .filter((f) => !/\.d\.ts$/i.test(f.path))
    .filter((f) => !/\.test\./i.test(f.path))
    .filter((f) => !/^(?:vite|tailwind|postcss|eslint|vitest|jest)\.config\.[a-z]+$/i.test(f.path))
    .filter((f) => !reachableClientFiles.has(f.path) && !serverReachable.has(f.path))
    .map((f) => f.path);

  return { reachableClientFiles, deadCodeFiles, serverEntryFiles };
}

export function buildCompactProjectManifest(
  files: ProjectFile[],
  instruction: string,
  options?: { maxFileBodies?: number; maxChars?: number },
): {
  manifestText: string;
  selectedFilesText: string;
  includedPaths: string[];
} {
  const maxFileBodies = options?.maxFileBodies ?? 4;
  const maxChars = options?.maxChars ?? 14_000;
  const terms = (instruction || '')
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((w) => w.length >= 3);

  const reach = analyzeReachabilityGraph(files);

  const scored = files.map((f) => {
    const clean = normalizeProjectFilePath(f.path);
    const meta = extractImportsAndExports(f);
    let score = 0;
    const lowerPath = clean.toLowerCase();
    const lowerContent = f.content.toLowerCase();
    if (lowerPath === 'src/app.tsx') score += 35;
    if (reach.deadCodeFiles.includes(clean)) score += 25;
    for (const term of terms) {
      if (lowerPath.includes(term)) score += 20;
      if (lowerContent.includes(term)) score += 8;
    }
    return {
      file: { ...f, path: clean },
      meta,
      score,
      dead: reach.deadCodeFiles.includes(clean),
    };
  });

  scored.sort((a, b) => b.score - a.score || a.file.path.localeCompare(b.file.path));

  const manifestText = scored
    .map(({ file, meta, dead }) => {
      const lines = file.content.split('\n').length;
      const ex = meta.exports.length > 0 ? ` exports=[${meta.exports.join(',')}]` : '';
      const tag = dead ? ' [UNIMPORTED_DEAD_MODULE]' : '';
      return `- ${file.path} (${lines} lines, ${file.content.length}B)${ex}${tag}`;
    })
    .join('\n');

  const selectedParts: string[] = [];
  const includedPaths: string[] = [];
  let usedChars = 0;

  for (const item of scored.slice(0, maxFileBodies)) {
    const snippet =
      item.file.content.length > 4800
        ? `${item.file.content.slice(0, 4800)}\n// ... [truncated for token budget; call read_file on ${item.file.path} for full text]`
        : item.file.content;
    if (usedChars + snippet.length > maxChars && includedPaths.length > 0) break;
    usedChars += snippet.length;
    includedPaths.push(item.file.path);
    selectedParts.push(`--- ${item.file.path} ---\n${snippet}`);
  }

  return {
    manifestText,
    selectedFilesText: selectedParts.join('\n\n'),
    includedPaths,
  };
}

export interface RequirementEvaluationInput {
  prompt: string;
  files: ProjectFile[];
  buildVerified: boolean;
  buildError?: string;
  typecheckErrors?: string[];
  previewHealth?: PreviewHealthSnapshot;
  interactiveGameplay?: {
    clickedCta?: string | null;
    desktopOverflowPx?: number;
    mobileLandscapeOverflowPx?: number;
    canvasFrameDeltaAfterInput?: number;
    hudVisible?: boolean;
    hudContrastOk?: boolean;
    reticleCentered?: boolean;
    skyVisible?: boolean;
    meanLuminance?: number;
    nearBlackRatio?: number;
    skyMeanLuminance?: number;
    centerColorVariety?: number;
    centerUniformRatio?: number;
    bottomMeanLuminance?: number;
    bottomColorVariety?: number;
    mobileOverlapCount?: number;
    mobileOverlaps?: string[];
    domInteractionChanged?: boolean;
    interactiveControlCount?: number;
    errorBoundaryTriggered?: boolean;
    apiKeyPromptDetected?: boolean;
    appAiExposed?: boolean;
    hudTextBefore?: string;
    hudTextAfter?: string;
    mouseLookResponsive?: boolean;
    twoClientMultiplayerPassed?: boolean;
    twoClientMultiplayerEvidence?: string;
  };
  securityWarnings?: string[];
  telemetry?: BuilderTelemetrySummary;
}

export function evaluateRequirementsAndVerification(
  input: RequirementEvaluationInput,
): VerificationSummaryReport {
  const intent = classifyPromptIntent(input.prompt, input.files);
  const reach = analyzeReachabilityGraph(input.files);
  const codeByPath = new Map<string, string>();
  const reachableCodeParts: string[] = [];
  const allPaths: string[] = [];

  for (const f of input.files) {
    const clean = normalizeProjectFilePath(f.path);
    allPaths.push(clean);
    codeByPath.set(clean, f.content);
    if (reach.reachableClientFiles.has(clean)) {
      reachableCodeParts.push(`/* FILE: ${clean} */\n${f.content}`);
    }
  }

  const reachableCode = reachableCodeParts.join('\n');
  const serverCode = reach.serverEntryFiles
    .map((p) => `/* SERVER: ${p} */\n${codeByPath.get(p) || ''}`)
    .join('\n');
  const requirements: RequirementVerificationEntry[] = [];
  const remainingIssues: string[] = [];
  const ph = input.previewHealth;
  const ig = input.interactiveGameplay;

  const hasChromeRun = Boolean(ph);
  const runtimeErrors = ph ? ph.runtimeErrorCount + ph.consoleErrorCount : 0;

  // 1. Visual & Environment Requirement (for 3D / Visual Apps)
  if (intent.wants3d) {
    const usesPerspective = /PerspectiveCamera/.test(reachableCode);
    const hasSunOrSky =
      (/DirectionalLight/.test(reachableCode) && /HemisphereLight|AmbientLight/.test(reachableCode)) ||
      /RoomEnvironment/.test(reachableCode);
    const hasDaylightSky =
      !/scene\.background\s*=\s*new\s+THREE\.Color\s*\(\s*0x0[0-5]0[0-5]0[0-8]\s*\)/i.test(reachableCode) &&
      (/(sky|SkyDome|ShaderMaterial|#87ceeb|0x7ec|0x87ce|0x9dd|0xbae6)/i.test(reachableCode) ||
        (ph?.meanLuminance !== undefined && ph.meanLuminance >= 48 && (ph.nearBlackRatio ?? 1) < 0.55));
    const darkSkyViolation = intent.wantsDaylightEnvironment && !hasDaylightSky;

    const missingGroundPlane = Boolean(
      ig &&
        typeof ig.bottomColorVariety === 'number' &&
        typeof ig.skyMeanLuminance === 'number' &&
        typeof ig.bottomMeanLuminance === 'number' &&
        ig.bottomColorVariety <= 2 &&
        Math.abs(ig.bottomMeanLuminance - ig.skyMeanLuminance) < 8 &&
        (ph?.canvasCount ?? 0) > 0,
    );
    const flatWallBlocked = Boolean(
      ig &&
        typeof ig.centerUniformRatio === 'number' &&
        typeof ig.centerColorVariety === 'number' &&
        ig.centerUniformRatio >= 0.94 &&
        ig.centerColorVariety <= 2 &&
        (ph?.canvasCount ?? 0) > 0,
    );

    const envFiles = allPaths.filter((p) => /map|texture|sky|terrain|world|app\.tsx/i.test(p));
    let status: RequirementVerificationStatus = 'Not implemented';
    let actual = 'Missing PerspectiveCamera 3D environment.';
    if (usesPerspective && hasSunOrSky) {
      if (darkSkyViolation || (ph && ph.nearBlackRatio !== undefined && ph.nearBlackRatio > 0.6 && !intent.wantsNightTheme)) {
        status = 'Partially implemented';
        actual = `3D scene exists, but daylight sky/lighting defect persists (meanLuminance=${ph?.meanLuminance ?? 'n/a'}, nearBlackRatio=${ph?.nearBlackRatio ?? 'n/a'}).`;
        remainingIssues.push(actual);
      } else if (missingGroundPlane) {
        status = 'Partially implemented';
        actual = `3D scene is missing a visible ground/terrain plane beneath objects (bottom band matches solid sky luminance=${ig?.bottomMeanLuminance}, variety=${ig?.bottomColorVariety}).`;
        remainingIssues.push(actual);
      } else if (flatWallBlocked) {
        status = 'Partially implemented';
        actual = `Player camera appears blocked against a flat wall/fog surface (centerUniformRatio=${ig?.centerUniformRatio}, centerColorVariety=${ig?.centerColorVariety}). Spawn with an open arena sightline.`;
        remainingIssues.push(actual);
      } else if (hasChromeRun && ph?.hudContrastOk !== false) {
        status = 'Implemented and verified';
        actual = `Daylight/stylized PerspectiveCamera 3D world rendered in Chrome (meanLuminance=${ph?.meanLuminance ?? 'ok'}, nearBlackRatio=${ph?.nearBlackRatio ?? 'ok'}).`;
      } else if (hasChromeRun && ph?.hudContrastOk === false) {
        status = 'Partially implemented';
        actual = '3D scene rendered, but HUD contrast check failed in Chrome.';
        remainingIssues.push(actual);
      } else {
        status = 'Implemented but not verified';
        actual = 'PerspectiveCamera + lighting wired cleanly in reachable code; headless Chrome visual run not executed yet.';
      }
    } else {
      remainingIssues.push(actual);
    }

    requirements.push({
      id: 'env_lighting',
      description: intent.wantsDaylightEnvironment
        ? 'Coherent 3D environment with daylight sky, lighting, shadows, terrain, and buildings'
        : '3D PerspectiveCamera environment with proper lighting and scene depth',
      expectedBehavior: 'Renders textured ground/sky/buildings/props with readable brightness and shadows matching prompt style',
      sourceFiles: envFiles,
      testProcedure: 'Analyze reachable Three.js light/sky setup + Chrome post-DEPLOY pixel luminance/contrast inspection',
      actualResult: actual,
      evidence: ph ? `luminance=${ph.meanLuminance}, nearBlack=${ph.nearBlackRatio}, canvases=${ph.canvasCount}` : 'static reachability only',
      status,
    });
  }

  // 2. First-Person Character Controller & Physics Requirement
  if (intent.wantsMovementAndCamera) {
    const hasWasd = /KeyW|KeyS|KeyA|KeyD/.test(reachableCode);
    const hasMouseLook = /pointerlock|requestPointerLock|mousemove|pointermove/i.test(reachableCode);
    const hasJumpGravity = /Space|velocity\.y|vel\.y|gravity|grounded|isGrounded/i.test(reachableCode);
    const hasCollision = /collid|aabb|box3|intersects|resolveCollision|obstacles/i.test(reachableCode);

    const missingParts: string[] = [];
    if (!hasWasd) missingParts.push('WASD movement');
    if (!hasMouseLook) missingParts.push('mouse-look / pointer lock + drag fallback');
    if (intent.wantsPhysics && !hasJumpGravity) missingParts.push('jump + gravity');
    if (intent.wantsPhysics && !hasCollision) missingParts.push('obstacle collision resolution');

    let status: RequirementVerificationStatus;
    let actual: string;
    if (missingParts.length === 4 || (!hasWasd && !hasMouseLook)) {
      status = 'Not implemented';
      actual = `Missing character controller systems: ${missingParts.join(', ')}.`;
      remainingIssues.push(actual);
    } else if (missingParts.length > 0) {
      status = 'Partially implemented';
      actual = `Partial character controller: present WASD=${hasWasd}, missing ${missingParts.join(', ')}.`;
      remainingIssues.push(actual);
    } else if (ig && typeof ig.canvasFrameDeltaAfterInput === 'number') {
      if (ig.canvasFrameDeltaAfterInput > 0) {
        status = 'Implemented and verified';
        actual = `WASD, mouse look, gravity/jump, and AABB collision wired; Chrome input caused live frame delta=${ig.canvasFrameDeltaAfterInput}.`;
      } else {
        status = 'Partially implemented';
        actual = 'Character controller code present, but KeyW/Space/Mouse Chrome input produced zero frame change (frameDelta=0).';
        remainingIssues.push(actual);
      }
    } else {
      status = 'Implemented but not verified';
      actual = 'WASD, mouse look, gravity/jump, and collision handlers wired in reachable code; interactive input delta not measured.';
    }

    requirements.push({
      id: 'character_physics',
      description: 'First-person camera, mouse look (pointer lock + drag fallback), WASD movement, jump, gravity & obstacle collisions',
      expectedBehavior: 'Camera rotates smoothly on mouse move/drag, WASD moves relative to look yaw, Space jumps with gravity, walls block pass-through',
      sourceFiles: allPaths.filter((p) => /app\.tsx|physics|player|controller|engine/i.test(p)),
      testProcedure: 'Inspect reachable event handlers/physics loop and dispatch KeyW/Space/Mouse events in Chrome WebGL',
      actualResult: actual,
      evidence: ig ? `frameDelta=${ig.canvasFrameDeltaAfterInput ?? 'n/a'}` : 'code reachability check',
      status,
    });
  }

  // 3. Weapon Mechanics (Shooting, Hit Detection, Tracers, Ammo/Reload, Health/Respawn)
  if (intent.wantsWeaponMechanics) {
    const hasRaycastOrProj = /Raycaster|intersectObjects|intersectObject|projectiles|bullets/i.test(reachableCode);
    const hasReloadOrAmmo = /reload|KeyR/i.test(reachableCode) && /ammo/i.test(reachableCode);
    const hasDamageOrHealth = /hp|health/i.test(reachableCode) && /damage|hit|takeDamage|kills/i.test(reachableCode);
    const missing: string[] = [];
    if (!hasRaycastOrProj) missing.push('raycast/projectile hit detection & tracers');
    if (!hasReloadOrAmmo) missing.push('reload + ammo loop');
    if (!hasDamageOrHealth) missing.push('health/damage/kill tracking');

    let status: RequirementVerificationStatus;
    let actual: string;
    if (missing.length >= 2) {
      status = hasReloadOrAmmo || /onShoot|ammo/i.test(reachableCode) ? 'Partially implemented' : 'Not implemented';
      actual = `Shooting mechanics incomplete — missing ${missing.join(', ')}.`;
      remainingIssues.push(actual);
    } else if (missing.length === 1) {
      status = 'Partially implemented';
      actual = `Weapon mechanics missing ${missing[0]}.`;
      remainingIssues.push(actual);
    } else if (ig?.hudTextAfter && ig.hudTextBefore && ig.hudTextAfter !== ig.hudTextBefore) {
      status = 'Implemented and verified';
      actual = 'Raycast hit detection, tracers, ammo/reload, and damage/kill state verified interactively in Chrome.';
    } else if (hasChromeRun && ph?.reticleCentered !== false && ph?.hudContrastOk !== false) {
      status = 'Implemented and verified';
      actual = 'Raycast shooting, tracers, reload, and damage systems wired and HUD verified in Chrome.';
    } else {
      status = 'Implemented but not verified';
      actual = 'Weapon/damage mechanics present in reachable code; interactive combat verification incomplete.';
    }

    requirements.push({
      id: 'combat_mechanics',
      description: 'Weapon firing, raycast/projectile hit detection, tracers, ammo/reload, health/damage & respawning',
      expectedBehavior: 'Firing renders tracer/recoil, decrements ammo, reloads with R/button, registers hits and tracks K/D',
      sourceFiles: allPaths.filter((p) => /weapon|hud|app\.tsx|combat/i.test(p)),
      testProcedure: 'Verify reachable combat handlers, reticle centering, HUD contrast & shoot click behavior',
      actualResult: actual,
      evidence: `reticleCentered=${ph?.reticleCentered ?? 'unknown'}, hudContrastOk=${ph?.hudContrastOk ?? 'unknown'}`,
      status,
    });
  }

  // 4. Bots (Active Imported & Spawned Enemy Entities — catches dead enemies.ts!)
  if (intent.wantsBots) {
    const enemyFiles = allPaths.filter((p) => /enem|bot/i.test(p));
    const anyDeadEnemy = enemyFiles.some((ef) => !reach.reachableClientFiles.has(ef));
    const hasSpawning = /(spawnBots|spawnEnemies|createBot|createEnemy|enemies\.push|bots\.push)/i.test(reachableCode);
    const hasBotAiUpdate = /(updateBots|updateEnemies|target|chase|patrol|botShoot)/i.test(reachableCode);

    let status: RequirementVerificationStatus;
    let actual: string;
    if (anyDeadEnemy && !hasSpawning) {
      status = 'Not implemented';
      actual = `Dead code detected: ${enemyFiles.join(', ')} exists but is NOT imported or spawned from entry point.`;
      remainingIssues.push(actual);
    } else if (!hasSpawning || !hasBotAiUpdate) {
      status = enemyFiles.length > 0 ? 'Partially implemented' : 'Not implemented';
      actual = 'Bot creation/AI update loop is missing or unreachable from active game loop.';
      remainingIssues.push(actual);
    } else if (hasChromeRun && runtimeErrors === 0) {
      status = 'Implemented and verified';
      actual = 'Bots are imported into reachable game loop, spawned, updated with AI/health/respawn, and run with 0 runtime errors.';
    } else {
      status = 'Implemented but not verified';
      actual = 'Bot spawning and AI update logic imported into game loop; runtime execution pending.';
    }

    requirements.push({
      id: 'ai_bots',
      description: 'Active bots spawned in arena with patrol/target AI, collision, health, damage, and respawn',
      expectedBehavior: 'Enemy module is imported by entry game engine, spawns multi-part 3D bots, moves, fights, and respawns',
      sourceFiles: enemyFiles,
      testProcedure: 'Verify import reachability from src/App.tsx + active bot spawn/update calls + zero runtime errors',
      actualResult: actual,
      evidence: `reachableEnemyFiles=${enemyFiles.filter((ef) => reach.reachableClientFiles.has(ef)).length}/${enemyFiles.length}`,
      status,
    });
  }

  // 5. Multiple Selectable Maps
  if (intent.wantsMultipleMaps) {
    const mapFiles = allPaths.filter((p) => /map|arena/i.test(p));
    const mapMatchCount = (reachableCode.match(/\b(id:\s*['"][a-z0-9_-]+['"]|case\s+['"][a-z0-9_-]+['"])/gi) || []).length;
    const hasMapSelector = /setMap|selectedMap|currentMap|MAPS|ARENAS/i.test(reachableCode);

    let status: RequirementVerificationStatus;
    let actual: string;
    if (!hasMapSelector || mapMatchCount < 2) {
      status = 'Not implemented';
      actual = 'Single fixed map only — missing multiple genuinely distinct selectable maps with transitions.';
      remainingIssues.push(actual);
    } else if (hasChromeRun && runtimeErrors === 0) {
      status = 'Implemented and verified';
      actual = `Multiple selectable maps implemented (${mapMatchCount} map definitions) with map selection & geometry rebuild.`;
    } else {
      status = 'Implemented but not verified';
      actual = `Multiple map configurations found (${mapMatchCount}); live map transition not yet exercised in Chrome.`;
    }

    requirements.push({
      id: 'multiple_maps',
      description: 'Multiple genuinely distinct selectable maps with separate geometry, colliders, and spawns',
      expectedBehavior: 'UI exposes >= 2 selectable maps; switching rebuilds 3D terrain/cover/spawns cleanly',
      sourceFiles: mapFiles,
      testProcedure: 'Verify reachable map configs + selector UI + buildArena teardown/rebuild',
      actualResult: actual,
      evidence: `mapDefinitions=${mapMatchCount}, selectorWired=${hasMapSelector}`,
      status,
    });
  }

  // 6. Real Multiplayer Server & Client Sync (Never confuse bots with multiplayer!)
  if (intent.wantsMultiplayer) {
    const hasServerFile = reach.serverEntryFiles.length > 0;
    const hasWsServer = /(WebSocketServer|new\s+WebSocket\.Server|ws|upgrade.*websocket)/i.test(serverCode);
    const hasClientWs = /new\s+WebSocket\s*\(|useMultiplayer/i.test(reachableCode);
    const twoClientOk = Boolean(ig?.twoClientMultiplayerPassed);

    let status: RequirementVerificationStatus;
    let actual: string;
    if (!hasServerFile || !hasWsServer) {
      status = hasClientWs ? 'Partially implemented' : 'Not implemented';
      actual = 'Missing real WebSocket server implementation (`server/gameServer.ts` omitted or lacks WebSocket handling). Local bots are NOT multiplayer.';
      remainingIssues.push(actual);
    } else if (!hasClientWs) {
      status = 'Partially implemented';
      actual = 'WebSocket server file exists, but frontend `src/App.tsx` does not connect via WebSocket client.';
      remainingIssues.push(actual);
    } else if (twoClientOk) {
      status = 'Implemented and verified';
      actual = ig?.twoClientMultiplayerEvidence || 'Real WebSocket server tested with >= 2 concurrent connected clients syncing state & hits.';
    } else {
      status = 'Implemented but not verified';
      actual = `WebSocket server (${reach.serverEntryFiles.join(', ')}) and client WebSocket code exist, but live 2-client WebSocket integration has NOT been executed.`;
    }

    requirements.push({
      id: 'multiplayer_ws',
      description: 'Real WebSocket multiplayer server, player join/leave, state sync, validation, disconnect cleanup & 2-client test',
      expectedBehavior: 'Two independent clients connect via WebSocket, sync movement/shots/K-D cleanly without fake counts',
      sourceFiles: [...reach.serverEntryFiles, ...allPaths.filter((p) => /socket|multiplayer|network/i.test(p))],
      testProcedure: 'Inspect server/ WebSocket code + client WebSocket wiring + run live 2-client connection test',
      actualResult: actual,
      evidence: ig?.twoClientMultiplayerEvidence || `serverFiles=${reach.serverEntryFiles.length}, clientWs=${hasClientWs}`,
      status,
    });
  }

  // 7. Mobile Horizontal Landscape Controls & Responsive Window Resize (3D shooters require full touch HUD; non-3D checks clean responsive layout & zero overlaps)
  if (intent.wantsMobileControls && intent.wants3d) {
    const mobileFiles = allPaths.filter((p) => /mobile|touch|control/i.test(p));
    const hasJoystick = /joystick|thumbstick|touchstart|touchmove|onMoveStick/i.test(reachableCode);
    const hasLookPad = /look|onLook|touchmove/i.test(reachableCode);
    const hasAimJumpReload =
      /aim/i.test(reachableCode) && /jump/i.test(reachableCode) && /reload/i.test(reachableCode);
    const hasResizeHandler = /addEventListener\s*\(\s*['"]resize['"]/i.test(reachableCode);

    const missingMob: string[] = [];
    if (!hasJoystick) missingMob.push('movement thumbstick');
    if (!hasLookPad) missingMob.push('touch look pad');
    if (!hasAimJumpReload) missingMob.push('Aim/Jump/Reload buttons');
    if (!hasResizeHandler) missingMob.push('window resize camera/renderer handler');

    let status: RequirementVerificationStatus;
    let actual: string;
    if (missingMob.length >= 3) {
      status = mobileFiles.length > 0 ? 'Partially implemented' : 'Not implemented';
      actual = `Mobile controls severely incomplete — missing ${missingMob.join(', ')}.`;
      remainingIssues.push(actual);
    } else if (missingMob.length > 0) {
      status = 'Partially implemented';
      actual = `Mobile controls missing ${missingMob.join(', ')}.`;
      remainingIssues.push(actual);
    } else if (hasChromeRun && (ph?.mobileLandscapeOverflowPx ?? 0) <= 24 && (ig?.mobileOverlapCount ?? 0) === 0) {
      status = 'Implemented and verified';
      actual = `Responsive mobile landscape (844x390) thumbstick, look pad, Aim/Shoot/Jump/Reload & resize verified (overflow=${ph?.mobileLandscapeOverflowPx ?? 0}px, overlaps=0).`;
    } else if (hasChromeRun && (ig?.mobileOverlapCount ?? 0) > 0) {
      status = 'Partially implemented';
      actual = `Mobile landscape controls overlap on 844x390 (${(ig?.mobileOverlaps || []).join(', ')}). Reposition HUD/buttons cleanly.`;
      remainingIssues.push(actual);
    } else {
      status = 'Implemented but not verified';
      actual = 'Full mobile touch controls & resize listener wired cleanly; 844x390 browser check not yet verified.';
    }

    requirements.push({
      id: 'mobile_controls',
      description: 'Responsive mobile landscape (844x390) joystick, camera touch look, Fire/Aim/Jump/Reload & resize handling',
      expectedBehavior: 'Zero overflow at 844x390; thumbstick + touch buttons drive player movement, look, aim, jump & reload cleanly',
      sourceFiles: mobileFiles,
      testProcedure: 'Inspect reachable touch handlers + resize listener + test in Chrome at 844x390',
      actualResult: actual,
      evidence: `overflowPx=${ph?.mobileLandscapeOverflowPx ?? 'n/a'}, resizeListener=${hasResizeHandler}`,
      status,
    });
  }

  // 8. 2D Canvas Game / Interactive Canvas App Requirement
  if (intent.wants2dCanvas) {
    const hasCanvas = /<canvas\b|getContext\s*\(\s*['"]2d['"]\s*\)/i.test(reachableCode);
    const hasLoop = /requestAnimationFrame|useFrame/i.test(reachableCode);
    const hasInput = /keydown|pointerdown|touchstart|mousedown|mousemove|onClick/i.test(reachableCode);
    let status: RequirementVerificationStatus;
    let actual: string;
    if (!hasCanvas || !hasLoop) {
      status = hasCanvas ? 'Partially implemented' : 'Not implemented';
      actual = `2D Canvas app incomplete — hasCanvas=${hasCanvas}, animationLoop=${hasLoop}.`;
      remainingIssues.push(actual);
    } else if (!hasInput) {
      status = 'Partially implemented';
      actual = '2D Canvas renders loop, but lacks keyboard/pointer/touch input handlers.';
      remainingIssues.push(actual);
    } else if (hasChromeRun && ((ph?.canvasCount ?? 0) === 0 || (ig?.canvasFrameDeltaAfterInput ?? 0) < 20)) {
      status = 'Partially implemented';
      actual = `2D Canvas did not show active rendered frame updates after CTA/input (canvases=${ph?.canvasCount ?? 0}, frameDelta=${ig?.canvasFrameDeltaAfterInput ?? 0}).`;
      remainingIssues.push(actual);
    } else if (hasChromeRun && (ig?.mobileOverlapCount ?? 0) > 0) {
      status = 'Partially implemented';
      actual = `2D Canvas controls overlap on mobile landscape 844x390 (${(ig?.mobileOverlaps || []).join(', ')}).`;
      remainingIssues.push(actual);
    } else if (hasChromeRun && runtimeErrors === 0) {
      status = 'Implemented and verified';
      actual = `Interactive 2D Canvas loop, controls, and responsive layout verified in Chrome (frameDelta=${ig?.canvasFrameDeltaAfterInput ?? 0}, overlaps=0).`;
    } else {
      status = 'Implemented but not verified';
      actual = '2D Canvas loop and controls wired cleanly; Chrome interaction pending.';
    }
    requirements.push({
      id: 'canvas_2d_app',
      description: 'Interactive 2D Canvas rendering loop, responsive scaling, keyboard/touch controls & HUD without overlap',
      expectedBehavior: 'Continuously renders 2D Canvas, responds visibly to input, zero runtime errors and zero mobile overlap',
      sourceFiles: reach.reachableClientFiles.size > 0 ? Array.from(reach.reachableClientFiles).slice(0, 8) : allPaths.slice(0, 8),
      testProcedure: 'Run tsc/esbuild + mount canvas in Chrome + click CTA + send keyboard/pointer inputs',
      actualResult: actual,
      evidence: `canvasCount=${ph?.canvasCount ?? 0}, frameDelta=${ig?.canvasFrameDeltaAfterInput ?? 'n/a'}`,
      status,
    });
  }

  // 9. Interactive Web App / AI Chat App (e.g. ChatGPT / Gemini Clone) Requirement
  if (intent.wantsAppAi) {
    const usesMistBackendAi = /\/api\/app-ai|window\.mistAI|mistAI\./i.test(reachableCode);
    const asksUserForKey = ig?.apiKeyPromptDetected || /enter (your )?(openai|gemini|api) key|paste api key/i.test(reachableCode);
    let status: RequirementVerificationStatus;
    let actual: string;
    if (!usesMistBackendAi || asksUserForKey) {
      status = usesMistBackendAi ? 'Partially implemented' : 'Not implemented';
      actual = asksUserForKey
        ? 'AI app asks end-users for an API key instead of using Mist built-in `/api/app-ai` / `window.mistAI` relay.'
        : 'AI chat/assistant UI missing real `POST /api/app-ai` or `window.mistAI` calls.';
      remainingIssues.push(actual);
    } else if (hasChromeRun && (runtimeErrors > 0 || ig?.errorBoundaryTriggered || ig?.domInteractionChanged === false)) {
      status = 'Partially implemented';
      actual = `AI web app rendered, but interactive prompt submission / DOM update or runtime check failed (errors=${runtimeErrors}, domChanged=${ig?.domInteractionChanged}).`;
      remainingIssues.push(actual);
    } else if (hasChromeRun && runtimeErrors === 0) {
      status = 'Implemented and verified';
      actual = 'Interactive AI web app wired to `/api/app-ai` / `window.mistAI`, zero API-key nag, responsive DOM interaction verified in Chrome.';
    } else {
      status = 'Implemented but not verified';
      actual = 'App AI endpoints wired cleanly without prompting for user keys; Chrome verification pending.';
    }
    requirements.push({
      id: 'interactive_ai_app',
      description: 'Live AI chat/assistant web app wired to Mist /api/app-ai with responsive threads, composer & zero API key prompt',
      expectedBehavior: 'Typing a message and submitting calls real App AI without asking for an API key and updates UI state cleanly',
      sourceFiles: reach.reachableClientFiles.size > 0 ? Array.from(reach.reachableClientFiles).slice(0, 8) : allPaths.slice(0, 8),
      testProcedure: 'Inspect reachable AI calls + Chrome fill/submit test + check desktop/mobile overflow and zero errors',
      actualResult: actual,
      evidence: `usesAppAi=${usesMistBackendAi}, domChanged=${ig?.domInteractionChanged ?? 'n/a'}, appAiExposed=${ig?.appAiExposed ?? 'n/a'}`,
      status,
    });
  }

  // Generic build/runtime check entry if prompt wasn't 3D/game/AI specific
  if (requirements.length === 0) {
    const interactiveOk = !hasChromeRun || ((ig?.interactiveControlCount ?? 1) > 0 && ig?.domInteractionChanged !== false);
    const visualOverlapOk = !hasChromeRun || (ig?.mobileOverlapCount ?? 0) === 0;
    const healthy = input.buildVerified && hasChromeRun && runtimeErrors === 0 && !ig?.errorBoundaryTriggered && reach.deadCodeFiles.length === 0 && interactiveOk && visualOverlapOk;
    if (hasChromeRun && !interactiveOk) {
      remainingIssues.push('Interactive web controls did not update DOM state when exercised in Chrome.');
    }
    if (hasChromeRun && !visualOverlapOk) {
      remainingIssues.push(`Mobile layout overlap detected on 844x390 (${(ig?.mobileOverlaps || []).join(', ')}).`);
    }
    requirements.push({
      id: 'core_app_build',
      description: 'Core requested application UI compiles cleanly, renders with zero runtime errors, interactive controls work, and no dead modules',
      expectedBehavior: 'Clean TypeScript + esbuild output, responsive non-blank DOM, and interactive state transitions in Chrome',
      sourceFiles: reach.reachableClientFiles.size > 0 ? Array.from(reach.reachableClientFiles).slice(0, 8) : allPaths.slice(0, 8),
      testProcedure: 'Run tsc + esbuild + click/type interactive controls in Chrome (1280x800 & 844x390)',
      actualResult: input.buildVerified
        ? healthy
          ? 'Built and verified cleanly in Chrome with interactive DOM updates and 0 runtime errors.'
          : hasChromeRun
            ? `Chrome found UI/interaction issue(s): runtimeErrors=${runtimeErrors}, domChanged=${ig?.domInteractionChanged}, overlaps=${ig?.mobileOverlapCount ?? 0}.`
            : 'Built cleanly; live browser inspection pending.'
        : `Build failed: ${input.buildError || 'unknown error'}`,
      evidence: `files=${allPaths.length}, deadCode=${reach.deadCodeFiles.length}, domChanged=${ig?.domInteractionChanged ?? 'n/a'}`,
      status: !input.buildVerified
        ? 'Not implemented'
        : healthy
          ? 'Implemented and verified'
          : hasChromeRun || reach.deadCodeFiles.length > 0
            ? 'Partially implemented'
            : 'Implemented but not verified',
    });
  }

  if (reach.deadCodeFiles.length > 0) {
    remainingIssues.push(`Unimported dead module(s) not reachable from entry point: ${reach.deadCodeFiles.join(', ')}`);
  }

  const buildPassed = input.buildVerified && (input.typecheckErrors?.length ?? 0) === 0;
  const runtimeStatus: VerificationSummaryReport['runtimeStatus'] = !hasChromeRun
    ? 'not_run'
    : runtimeErrors === 0 && (ph?.textLength ?? 0) + (ph?.canvasCount ?? 0) > 0
      ? 'passed'
      : 'failed';
  const visualStatus: VerificationSummaryReport['visualStatus'] = !hasChromeRun
    ? 'not_run'
    : (ph?.horizontalOverflowPx ?? 0) <= 24 &&
        (ph?.mobileLandscapeOverflowPx ?? 0) <= 24 &&
        (ig?.mobileOverlapCount ?? 0) === 0 &&
        ph?.hudContrastOk !== false &&
        ph?.reticleCentered !== false &&
        !(intent.wantsDaylightEnvironment && (ph?.meanLuminance ?? 0) < 42) &&
        !remainingIssues.some((x) => /missing a visible ground|flat wall|overlap/i.test(x))
      ? 'passed'
      : 'failed';

  const allImplementedAndVerified = requirements.every((r) => r.status === 'Implemented and verified');
  const anyUnimplementedOrPartial = requirements.some(
    (r) => r.status === 'Not implemented' || r.status === 'Partially implemented',
  );
  const requirementCompleteness: VerificationSummaryReport['requirementCompleteness'] =
    allImplementedAndVerified
      ? 'complete'
      : anyUnimplementedOrPartial
        ? 'incomplete'
        : 'partial';

  const functionalStatus: VerificationSummaryReport['functionalStatus'] =
    !hasChromeRun
      ? 'not_run'
      : allImplementedAndVerified
        ? 'passed'
        : anyUnimplementedOrPartial
          ? 'failed'
          : 'partially_verified';

  const securityWarnings = input.securityWarnings || [];
  const securityStatus: VerificationSummaryReport['securityStatus'] =
    securityWarnings.some((w) => /critical|secret|traversal|injection/i.test(w))
      ? 'failed'
      : securityWarnings.length > 0
        ? 'warning'
        : 'passed';

  const verifiedClean =
    buildPassed &&
    runtimeStatus === 'passed' &&
    visualStatus === 'passed' &&
    functionalStatus === 'passed' &&
    requirementCompleteness === 'complete' &&
    securityStatus !== 'failed' &&
    remainingIssues.length === 0 &&
    reach.deadCodeFiles.length === 0;

  return {
    buildStatus: buildPassed ? 'passed' : 'failed',
    runtimeStatus,
    visualStatus,
    functionalStatus,
    requirementCompleteness,
    securityStatus,
    verifiedClean,
    remainingIssues: Array.from(new Set(remainingIssues)),
    deadFiles: reach.deadCodeFiles,
    unimportedModules: reach.deadCodeFiles,
    requirements,
    telemetry: input.telemetry,
  };
}
