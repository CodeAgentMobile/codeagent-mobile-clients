/**
 * Preview bring-up orchestrator — the staged pipeline behind the
 * `preview_start` command:
 *
 *   provisionDeps → startDevServer → establishTunnel → register + ready
 *   (Expo: provisionDeps → bringUpPublicUrl → startDevServer → register + ready)
 *
 * Extracted from the former ~640-line `previewStartH` body in
 * `commands/start/handlers.ts`. The handler keeps the relay/session
 * plumbing (HandlerContext, pluginAuthToken, fire-and-forget dispatch)
 * and passes ONE `emit(type, payload)` closure down here — this module
 * never touches the transport, so every stage is unit-testable with a
 * plain spy.
 *
 * All collaborators are called through the `previewSvc` namespace
 * import (same pattern as handlers.ts) so unit tests can intercept
 * them with module mocks / namespace spies under this repo's
 * esbuild/CJS transform.
 */
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import which from 'which';
import { USER_EVENTS, type PreviewDetection } from '@codeam/shared';
import { log } from '../logger';
import { killQuiet } from '../../lib/quiet';
import * as previewSvc from './index';
import { writeActivePreviewMarker } from './active-marker';
import { resolveDetectionCwd } from './detection-cwd';
import { applyPreviewHostAllow } from './host-allow';
import { restoreProjectEnvIfMissing } from '../project-env';
import { resolveNamedTunnel } from './named-tunnel';
import { bringUpInspector } from './inspector-bringup';
import {
  announcedPortListening,
  resolveServedAddress,
  stripAnsi,
  type ServedAddress,
} from './served-address';
import type { InspectorProxy } from './inspector-proxy';
import { devRequestHeaders, startAppServerProxy, type AppServerProxy } from './app-server-proxy';
import * as remixServer from './remix-app-server';
import { fetchNamedPreviewTunnel } from '../pairing.service';
import { stopExportTunnel } from '../../scratch/export-tunnel';

/**
 * Time budgets for the preview bring-up's blocking command steps
 * (BUG 1). Without these a stalled step — most commonly a fresh
 * codespace's `pnpm install` with no node_modules — wedges the whole
 * pipeline and the user waits on the spinner indefinitely.
 *
 * Installs get the generous budget (a cold monorepo install legitimately
 * runs into minutes); codegen / prebuild steps get the tighter one.
 */
const INSTALL_TIMEOUT_MS = 5 * 60_000;
const SETUP_TIMEOUT_MS = 2 * 60_000;

/** One deadline for BOTH tunnel flavours (named + quick). 45 s covers a
 *  cold launch (binary download, QUIC handshake). */
const TUNNEL_REGISTER_DEADLINE_MS = 45_000;

/** Every event type the bring-up pipeline emits. Subset of the
 *  `postPreviewEvent` union so the handler's closure typechecks. */
export type PreviewStartEventType =
  | typeof USER_EVENTS.PREVIEW_STARTING
  | typeof USER_EVENTS.PREVIEW_READY
  | typeof USER_EVENTS.PREVIEW_ERROR
  | typeof USER_EVENTS.PREVIEW_PROGRESS;

/**
 * The single fire-and-forget event emitter the orchestrator publishes
 * through — replaces the former scattered `void postPreviewEvent(…)`
 * call sites. Payloads/order are byte-identical to the pre-extraction
 * handler. Errors must be swallowed by the implementation: progress is
 * best-effort UX, not load-bearing.
 */
export type EmitPreviewEvent = (
  type: PreviewStartEventType,
  payload: Record<string, unknown>,
) => void;

export interface PreviewStartArgs {
  sessionId: string;
  detection: PreviewDetection;
  cwd: string;
  emit: EmitPreviewEvent;
  /**
   * Optional plugin auth for the per-repo `.env` vault restore. When present,
   * the provisionDeps stage restores a previously-saved `.env` for this repo
   * (if the working copy has none) before the dev server spawns. Omitted →
   * restore is skipped (older/unauthed callers, tests).
   */
  projectEnvAuth?: { pluginId: string; pluginAuthToken?: string };
}

/** Internal per-run context threaded through the stages. */
interface StageCtx extends PreviewStartArgs {
  /**
   * The workspace root (`PreviewStartArgs.cwd` as the caller passed it). Inside
   * the stages `cwd` is the APP's folder — the root joined with `detection.cwd`
   * (codeagent-hz3h) — while the restore marker and the per-repo `.env` vault
   * stay keyed by the root, where `codeam start` looks for them.
   */
  rootCwd: string;
  /**
   * Realtime milestone emitter — one per step the dev-server bring-up
   * traverses (ENV_DETECTED → SETUP_RUN → BOOT_SEQUENCE → BIND_PORT →
   * WAITING_FOR_READY → READY_DETECTED → TUNNEL_STARTING →
   * TUNNEL_READY). The mobile + landing `PreviewStartingLog` subscribes
   * to these on the per-user SSE bus and renders the HANDSHAKE_LOG card.
   */
  emitProgress: (step: string, message: string) => void;
  /** A Remix app's own server, when the project has one (`remix-app-server.ts`). */
  appServer?: AppServerUp;
}

/** The app's own server under `wrangler dev`, and the proxy that puts it on the preview's origin. */
interface AppServerUp {
  process: ReturnType<typeof spawn>;
  port: number;
  proxy: AppServerProxy | null;
}

/**
 * Compile the agent's `ready_pattern` into a RegExp the spawn
 * watcher uses to detect "the dev server is up". Case-insensitive
 * on purpose: the detection prompt often produces lowercase patterns
 * like `"ready in"` while Next.js prints `Ready in` (capital R) and
 * Vite prints `ready in` (lowercase). A case mismatch is invisible
 * to the user, stalls the entire pipeline at WAITING_FOR_READY, and
 * surfaces as `ERR_READY_TIMEOUT` 120 s later. Most ready strings
 * are unambiguous enough that the looser match never
 * false-positives in practice.
 */
export function compileReadyPattern(pattern: string): RegExp {
  return new RegExp(pattern, 'i');
}

export type ReadyOutcome =
  { kind: 'ready' } | { kind: 'exited'; code: number | null } | { kind: 'timeout' };

/** Minimal child-process surface `waitForDevServerReady` reads. Keeps
 *  the helper testable with a real `child_process.spawn` result OR a
 *  hand-rolled stub. */
export interface ChildProcessWithIO {
  readonly exitCode: number | null;
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
}

/**
 * Watch a freshly-spawned dev server's stdout+stderr for the
 * compiled `ready_pattern` regex. Resolves with the outcome instead
 * of throwing so the caller can map each terminal state to the
 * right `preview_error` payload without a try/catch.
 *
 * Slides a 32 KB window over recent output so a ready signal split
 * across multiple `data` chunks ("Read" + "y in 1.5s") still
 * matches. Cap keeps memory bounded; the real ready line always
 * lands within the first few seconds of output, well under it.
 *
 * Polls `exitCode` every 250 ms because the `'exit'` event fires
 * once and we need to bail mid-loop without racing — same cadence
 * the inline implementation used.
 *
 * NOTE the `data` listeners deliberately stay attached after this
 * resolves: `opts.onChunk` keeps feeding the caller's output tail
 * during the post-ready tunnel stage.
 */
/**
 * How long a dev server may take to print its ready line. Monorepo build
 * orchestrators (Nx, Turborepo, Lerna) build the app's dependency projects
 * FIRST — often a silent `tsc` — so 2 minutes timed out a healthy Nx app on a
 * CodeAgent Box while `nx run @dgi/shared:build` was still compiling
 * (break-it emulator 2026-09-25). Still bounded.
 */
export const DEV_SERVER_READY_TIMEOUT_MS = 120_000;
export const MONOREPO_READY_TIMEOUT_MS = 360_000;

export function devServerReadyTimeoutMs(detection: {
  framework: string;
  command?: string;
  args?: readonly string[];
}): number {
  const text = [detection.framework, detection.command ?? '', ...(detection.args ?? [])].join(' ');
  return /\b(nx|turbo|turborepo|lerna)\b/i.test(text)
    ? MONOREPO_READY_TIMEOUT_MS
    : DEV_SERVER_READY_TIMEOUT_MS;
}

export async function waitForDevServerReady(
  devServer: ChildProcessWithIO,
  readyRe: RegExp,
  opts: {
    timeoutMs: number;
    onChunk?: (chunk: string) => void;
    /**
     * Additive readiness fallback (BUG 1). The `readyRe` regex is the
     * PRIMARY signal; this probe only catches the cases it misses — a
     * server that's actually listening on its port but whose stdout
     * never trips the agent-supplied pattern (e.g. Next.js's
     * `▲ Next.js 14.x` / `- Local: http://...` lines). Resolve `true`
     * once the port is accepting connections. Polled in the same loop
     * as the regex; whichever fires first wins. Omit it (non-Next.js
     * frameworks where the regex is reliable) to keep the legacy
     * stdout-only behavior.
     */
    portProbe?: () => Promise<boolean>;
  } = {
    timeoutMs: 120_000,
  },
): Promise<ReadyOutcome> {
  let readyMatched = false;
  const READY_BUFFER_MAX = 32_768;
  let readyBuffer = '';
  const consume = (chunk: Buffer): void => {
    const s = chunk.toString();
    opts.onChunk?.(s);
    if (readyMatched) return;
    readyBuffer += s;
    if (readyBuffer.length > READY_BUFFER_MAX) {
      readyBuffer = readyBuffer.slice(-READY_BUFFER_MAX);
    }
    if (readyRe.test(readyBuffer)) readyMatched = true;
  };
  devServer.stdout?.on('data', consume);
  devServer.stderr?.on('data', consume);

  // Guard against overlapping probe calls when one connect attempt
  // outlasts the 250 ms poll tick.
  let probeInFlight = false;
  const deadline = Date.now() + opts.timeoutMs;
  while (!readyMatched && Date.now() < deadline) {
    if (devServer.exitCode !== null) {
      return { kind: 'exited', code: devServer.exitCode };
    }
    if (opts.portProbe && !probeInFlight) {
      probeInFlight = true;
      void opts
        .portProbe()
        .then((up) => {
          if (up) readyMatched = true;
        })
        .catch(() => {
          /* probe failures are non-fatal — the regex / deadline still apply */
        })
        .finally(() => {
          probeInFlight = false;
        });
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  if (readyMatched) return { kind: 'ready' };
  return { kind: 'timeout' };
}

/**
 * `npx <binary>` is unreliable as a long-running spawn target. npm 11's
 * `npm exec` (the npx wrapper) fork-spawns the resolved binary and the
 * parent process can exit before the child is fully wired up — leaving
 * the dev server alive but orphaned (PPID 1) while the CLI's
 * `spawn(...)` handle reports `exitCode = 0` and bails out as if the
 * server crashed.
 *
 * Symptom: Mobile/landing's Preview card shows
 * `ERR_SPAWN_FAILED · Dev server exited (code 0)` even though
 * `ss -ltnp` confirms the port is bound and `curl` succeeds.
 *
 * Fix: when the agent returns `command: 'npx', args: [<bin>, …]` and
 * `./node_modules/.bin/<bin>` exists, rewrite the spawn target to the
 * direct binary path. Deterministic, no shell intermediate, no
 * lifecycle race. Falls through unchanged for npx-installed-on-demand
 * scenarios (binary not local), preserving the existing behavior for
 * tools like `cloudflared` that legitimately need npx.
 */
export function normalizeDetectionForSpawn(
  detection: PreviewDetection,
  cwd: string,
): PreviewDetection {
  // pnpm/bun can't run the dev server on the codespace runtime: pnpm ≥10
  // needs Node ≥22.13 (it imports node:sqlite), which a user's own devcontainer
  // or machine may not have, and bun is often absent. The agent detection / saved `.codeam/preview.json`
  // may still carry `pnpm dev` (verified live: BOOT_SEQUENCE "pnpm dev" hung,
  // then ERR_SPAWN_FAILED). Rewrite the script run to npm — it always ships
  // with Node and reads the same package.json scripts. yarn is left alone
  // (yarn classic runs on Node 20). Only script runs are rewritten; one-off
  // binary fetches (`exec`/`dlx`/`x`) fall through unchanged.
  if (detection.command === 'pnpm' || detection.command === 'bun') {
    const raw = detection.args ?? [];
    const verb = raw[0];
    if (verb && !['exec', 'dlx', 'x'].includes(verb)) {
      const rest = verb === 'run' ? raw.slice(1) : raw;
      const [script, ...extra] = rest;
      if (script && !script.startsWith('-')) {
        // npm needs an explicit `--` before flags forwarded to the script;
        // pnpm/bun forward trailing args to the script implicitly.
        return {
          ...detection,
          command: 'npm',
          args: extra.length ? ['run', script, '--', ...extra] : ['run', script],
        };
      }
    }
  }
  if (detection.command !== 'npx') return detection;
  const args = detection.args ?? [];
  if (args.length === 0) return detection;
  const binName = args[0];
  if (binName.startsWith('-')) return detection;
  const binPath = path.join(cwd, 'node_modules', '.bin', binName);
  if (!fs.existsSync(binPath)) return detection;
  return {
    ...detection,
    command: binPath,
    args: args.slice(1),
  };
}

/**
 * Run the full preview bring-up for one `preview_start` (or restart).
 * Resolves when the pipeline reaches a terminal state — `preview_ready`
 * or a `preview_error` — every terminal state is announced through
 * `args.emit` before this resolves. Rejections are NOT handled here:
 * the caller owns the safety-net `preview_error` for unexpected throws.
 */
export async function runPreviewStart(args: PreviewStartArgs): Promise<void> {
  // Two connectors on one named tunnel would load-balance between the preview and the export server.
  await stopExportTunnel();
  const { sessionId, detection, emit } = args;
  const ctx: StageCtx = {
    ...args,
    rootCwd: args.cwd,
    emitProgress: (step, message) => {
      emit(USER_EVENTS.PREVIEW_PROGRESS, { step, message, timestamp: Date.now() });
    },
  };

  // Reuse guard: if a dev server for this session is already running,
  // re-opening the preview must NOT re-spawn it on the same port
  // (that hits EADDRINUSE → ERR_SPAWN_FAILED "Port N already in use").
  const existing = previewSvc.activePreviews.get(sessionId);
  // Un preview adoptado (`devServer === null`) está vivo por definición: solo
  // se adopta lo que está sirviendo.
  if (existing && existing.devServer?.exitCode !== 0 && existing.devServer?.exitCode == null) {
    log.info('preview', `reusing running preview for session=${sessionId} url=${existing.url}`);
    ctx.emitProgress('READY_DETECTED', 'reusing running preview');
    emit(USER_EVENTS.PREVIEW_READY, {
      url: existing.url,
      framework: existing.framework,
      port: detection.port,
      ...(existing.expoGoUrl ? { expoGoUrl: existing.expoGoUrl } : {}),
    });
    return;
  }

  // The app may live in a subfolder (`teleshop/` with its own `.venv`):
  // every stage below runs there. Refuse a folder outside the workspace or
  // one that is missing, with the reason, instead of a misleading ENOENT.
  const appDir = resolveDetectionCwd(args.cwd, detection.cwd);
  if (!appDir.ok) {
    emit(USER_EVENTS.PREVIEW_ERROR, { stage: 'spawn', message: appDir.message });
    return;
  }
  ctx.cwd = appDir.dir;

  // Keep our runtime files (.wrangler/, .codeam/) out of the user's git status. Best-effort.
  void previewSvc
    .gitExcludePath(ctx.rootCwd)
    .then((file) => file && previewSvc.addPreviewGitExcludes(file))
    .catch(() => undefined);

  emit(USER_EVENTS.PREVIEW_STARTING, {
    framework: detection.framework,
    port: detection.port,
  });
  ctx.emitProgress('ENV_DETECTED', `${detection.framework}`);

  if (!(await provisionDeps(ctx))) return;

  // A Remix project's own server (`server/`) runs beside the front, the way the platform runs it.
  // Started BEFORE the dev server so the front's first request finds it; torn down below unless
  // the preview was registered with it (every failure path after this point).
  const decl = remixServer.readRemixServer(ctx.cwd);
  if (decl) {
    const up = await startAppServer(ctx, decl);
    if (!up) return;
    ctx.appServer = up;
  }
  try {
    // Expo inverts the order — tunnel FIRST, then the dev server — because Expo
    // reads the public URL (`EXPO_PACKAGER_PROXY_URL`) from its env at startup.
    // Every other framework keeps dev server → tunnel. See `./expo.ts`.
    if (detection.framework === 'Expo') {
      await runExpoBringUp(ctx);
      return;
    }

    const dev = await startDevServer(ctx);
    if (!dev) return;
    // Vite only: its entry module is a sure signal (other frameworks keep the old readiness).
    if (/vite/i.test(detection.framework) && !(await appBuilds(ctx, dev.served.port, dev.served.host))) {
      if (dev.devServer) previewSvc.killProcessTree(dev.devServer, 'SIGTERM');
      return;
    }

    const fronted = await frontWithAppServer(ctx, dev);
    if (!fronted) return;

    const tun = await establishTunnel(ctx, fronted);
    if (!tun) return;

    announceReady(ctx, dev, tun);
  } finally {
    const own = ctx.appServer;
    if (own && previewSvc.activePreviews.get(sessionId)?.appServer !== own) stopAppServer(own);
  }
}

/**
 * Packages the app imports but neither declares nor has installed (a Remix export: the players
 * supply platform modules, so its package.json may miss `expo-clipboard` & co.). Installed with
 * `expo install` — SDK-compatible versions — which also records them in package.json: that is
 * what makes the repo runnable. Only names that exist on npm; aliases and built-ins never.
 * Best-effort: a failure leaves Metro to name the module.
 */
async function installMissingImports(ctx: StageCtx): Promise<void> {
  let missing: string[];
  try {
    missing = previewSvc.findMissingImports(ctx.cwd);
  } catch (err) {
    log.info('preview', `import scan failed (non-fatal): ${String(err)}`);
    return;
  }
  if (missing.length === 0) return;
  const exists = await Promise.all(missing.map((n) => previewSvc.npmPackageExists(n)));
  const real = missing.filter((_, i) => exists[i]);
  const skipped = missing.filter((_, i) => !exists[i]);
  if (skipped.length > 0) log.info('preview', `imports not on npm, not installed: ${skipped.join(', ')}`);
  if (real.length === 0) return;
  log.info(
    'preview',
    `the app imports ${real.join(', ')} but package.json doesn't declare them — ` +
      'installing with `expo install` (this adds them to package.json)',
  );
  const install = previewSvc.expoInstallCommand(ctx.cwd, real);
  ctx.emitProgress('SETUP_RUN', `expo install ${real.join(' ')} (modules the app imports)`);
  const r = await previewSvc.runSetupCommand(install.cmd, install.args, ctx.cwd, ctx.detection.env, {
    timeoutMs: INSTALL_TIMEOUT_MS,
  });
  if (r.status !== 'ok') log.info('preview', `expo install ${real.join(' ')} → ${r.status} (non-fatal)`);
}

/**
 * The page AND its entry script answer (Metro's bundle / Vite's module entry): a build error is a
 * `preview_error` with the build's own text, never a white page announced as ready. Running out of
 * time is not a failure (a first Metro build can be slow): the preview goes on.
 */
async function appBuilds(ctx: StageCtx, port: number, host?: string): Promise<boolean> {
  ctx.emitProgress('WAITING_FOR_READY', 'building the app');
  const health = await previewSvc.checkAppBundle(port, { host });
  if (health.ok === 'unknown') log.info('preview', `bundle check inconclusive: ${health.reason}`);
  if (health.ok !== false) return true;
  log.info('preview', `the app does not build (${health.status ?? '-'}):\n${health.error}`);
  ctx.emit(USER_EVENTS.PREVIEW_ERROR, {
    stage: 'spawn',
    message: `Your app didn't build:\n${health.error}`,
  });
  return false;
}

/** How long `wrangler dev` gets to bind its port (workerd's first start included). */
const APP_SERVER_READY_TIMEOUT_MS = 90_000;

/**
 * The app's own server: config with the platform's bindings, the D1 migrations, then
 * `wrangler dev` on a free loopback port. `null` after emitting the terminal `preview_error`.
 */
async function startAppServer(
  ctx: StageCtx,
  decl: remixServer.RemixServerDecl,
): Promise<AppServerUp | null> {
  const { emit, emitProgress, cwd } = ctx;
  const fail = (message: string): null => {
    emit(USER_EVENTS.PREVIEW_ERROR, { stage: 'spawn', message });
    return null;
  };
  const { missing } = remixServer.writeWranglerConfig(cwd, decl);
  if (missing.length > 0) {
    log.info('preview', `app server: ${missing.join(', ')} not set in .env — left unset, as on Remix`);
  }
  const { bin, installPrefix } = remixServer.wranglerBinary(cwd);
  if (installPrefix) {
    const version = remixServer.wranglerVersionFor();
    emitProgress('SETUP_RUN', `npm install wrangler@${version} (the app's server runtime)`);
    const r = await previewSvc.runSetupCommand(
      'npm',
      ['install', '--no-save', '--no-audit', '--no-fund', '--prefix', installPrefix, `wrangler@${version}`],
      cwd,
      undefined,
      { timeoutMs: INSTALL_TIMEOUT_MS },
    );
    if (r.status !== 'ok' || !fs.existsSync(bin)) {
      return fail(`The app's server needs wrangler, and installing it failed (${r.status}). Check the network and retry.`);
    }
  }
  if (decl.db && remixServer.migrationFiles(cwd).length > 0) {
    emitProgress('SETUP_RUN', 'wrangler d1 migrations apply DB --local');
    const r = await previewSvc.runSetupCommand(
      bin,
      remixServer.migrationsApplyArgs(cwd),
      cwd,
      remixServer.wranglerEnv(),
      { timeoutMs: INSTALL_TIMEOUT_MS },
    );
    if (r.status !== 'ok') {
      return fail(
        `The app's database migrations (server/migrations) failed to apply (${r.status}). ` +
          'The debug log has the statement that failed.',
      );
    }
  }
  const port = await remixServer.freePort();
  const inspectorPort = await remixServer.freePort();
  emitProgress('BOOT_SEQUENCE', `wrangler dev (the app's server) on :${port}`);
  const child = remixServer.spawnWranglerDev(bin, cwd, port, inspectorPort);
  let tail = '';
  const onChunk = (b: Buffer): void => {
    tail = (tail + b.toString('utf8')).slice(-4_000);
  };
  child.stdout?.on('data', onChunk);
  child.stderr?.on('data', onChunk);
  child.on('error', (err) => onChunk(Buffer.from(String(err))));
  const exited = new Promise<'exited'>((resolve) => child.once('exit', () => resolve('exited')));
  const ready = previewSvc
    .waitForPortListening(port, { timeoutMs: APP_SERVER_READY_TIMEOUT_MS, intervalMs: 300 })
    .then((ok) => (ok ? ('ready' as const) : ('timeout' as const)));
  const outcome = await Promise.race([ready, exited]);
  if (outcome !== 'ready') {
    previewSvc.killProcessTree(child, 'SIGKILL');
    log.info('preview', `app server failed (${outcome}):\n${tail}`);
    const reason = stripAnsi(tail).trim().split('\n').slice(-6).join('\n');
    return fail(`The app's server (server/) didn't start${reason ? `:\n${reason}` : '.'}`);
  }
  log.info('preview', `app server: wrangler dev ready on :${port}`);
  return { process: child, port, proxy: null };
}

function stopAppServer(up: AppServerUp): void {
  void up.proxy?.close().catch(() => undefined);
  previewSvc.killProcessTree(up.process, 'SIGTERM');
}

/**
 * A web app with its own server: the dev server is fronted by the app-server proxy, so the page's
 * relative `api/…` calls reach the server on the same origin. Without a server, `dev` unchanged.
 */
async function frontWithAppServer(ctx: StageCtx, dev: DevServerUp): Promise<DevServerUp | null> {
  const up = ctx.appServer;
  if (!up) return dev;
  try {
    up.proxy = await startAppServerProxy({
      devPort: dev.served.port,
      devHost: dev.served.host,
      serverPort: up.port,
      injectBase: false,
      routeRoot: true,
    });
  } catch (err) {
    if (dev.devServer) previewSvc.killProcessTree(dev.devServer, 'SIGTERM');
    ctx.emit(USER_EVENTS.PREVIEW_ERROR, { stage: 'spawn', message: `The app's server proxy failed: ${String(err)}` });
    return null;
  }
  return { ...dev, served: { ...dev.served, host: '127.0.0.1', port: up.proxy.port } };
}

/**
 * Expo bring-up: public URL first, then Metro spawned with that URL in its
 * env, announced as the `exps://` deep link Expo Go opens.
 *
 * ⚠️ Expo used to self-tunnel (`expo start --tunnel` → ngrok). That rode the
 * ngrok account whose token is hardcoded in `@expo/cli` and shared by every
 * anonymous Expo user — at its 5000-session cap the agent exits and Expo dies
 * with code 1, intermittently (2026-09-07, Rafael). Our own cloudflared in
 * front of Metro has no such shared ceiling. Full write-up in `./expo.ts`.
 */
async function runExpoBringUp(ctx: StageCtx): Promise<void> {
  const { detection, emit, emitProgress } = ctx;

  await installMissingImports(ctx);

  // The WEB preview (owner 2026-10-31): Metro serves the app to a browser once `react-dom`
  // resolves from the project, so the web packages are installed first (`--no-save`, the
  // project's package.json is the user's). Best-effort: without them the preview is the Expo Go
  // QR alone, as before.
  const webInstall = previewSvc.expoWebDepsInstall(ctx.cwd);
  let web = webInstall === null;
  if (webInstall) {
    emitProgress('SETUP_RUN', `${webInstall.cmd} ${webInstall.args.join(' ')} (Expo web preview)`);
    const r = await previewSvc.runSetupCommand(
      webInstall.cmd,
      webInstall.args,
      ctx.cwd,
      detection.env,
      {
        timeoutMs: INSTALL_TIMEOUT_MS,
      },
    );
    web = r.status === 'ok';
    if (!web) emitProgress('SETUP_RUN', `web packages not installed (${r.status}) — Expo Go only`);
  }

  // The app's own server: Metro behind the app-server proxy, which serves the server on the same
  // origin and hands the app its `__REMIX_SERVER_BASE__` (prepended to every bundle).
  let tunnelPort = detection.port;
  if (ctx.appServer) {
    try {
      ctx.appServer.proxy = await startAppServerProxy({
        devPort: detection.port,
        serverPort: ctx.appServer.port,
        injectBase: true,
        routeRoot: false,
      });
      tunnelPort = ctx.appServer.proxy.port;
    } catch (err) {
      emit(USER_EVENTS.PREVIEW_ERROR, { stage: 'spawn', message: `The app's server proxy failed: ${String(err)}` });
      return;
    }
  }
  // The WEB build is react-native-web DOM, so the element inspector (Point mode's hover highlight +
  // element picks, the same picker as Remix) works on it exactly as on a Vite app. It sits first,
  // in front of the app-server proxy / Metro; Expo Go asks for manifests and bundles, never an
  // HTML navigation, so it never sees the script. Metro 500s a same-origin `Origin` that isn't its
  // own host, hence `devRequestHeaders`. No web build → no DOM → no inspector (QR only).
  const inspection = web
    ? await bringUpInspector(tunnelPort, {
        upstreamHeaders: devRequestHeaders,
        log: (m) => log.info('preview', m),
      })
    : { port: tunnelPort, proxy: null };
  const closeInspector = (): void => void inspection.proxy?.close().catch(() => undefined);

  emitProgress('TUNNEL_STARTING', `cloudflared quick tunnel → Expo :${detection.port}`);
  const pub = await bringUpPublicUrl(ctx, inspection.port);
  if (!pub.ok) {
    closeInspector();
    emit(USER_EVENTS.PREVIEW_ERROR, { stage: 'tunnel', message: pub.message });
    return;
  }

  const dev = await startDevServer(ctx, {
    [previewSvc.EXPO_PACKAGER_PROXY_URL_ENV]: pub.url,
    // A Remix MOBILE export has .tsx files and no `typescript` dependency: without this, a
    // non-interactive `expo start` exits ("you're trying to use TypeScript but don't have the
    // required dependencies installed"). Metro transpiles TS with Babel; the preview never
    // type-checks, so the prerequisite is skipped instead of installing anything.
    EXPO_NO_TYPESCRIPT_SETUP: '1',
  });
  if (!dev) {
    // Terminal event already emitted (error, or a `preview_ready` reuse that
    // has its own tunnel) — don't leak the connector we brought up first.
    killQuiet(pub.tunnel);
    closeInspector();
    return;
  }

  if (web && !(await appBuilds(ctx, detection.port))) {
    if (dev.devServer) previewSvc.killProcessTree(dev.devServer, 'SIGTERM');
    killQuiet(pub.tunnel);
    closeInspector();
    return;
  }

  const expoGoUrl = previewSvc.expoGoDeepLink(pub.url);
  announceReady(ctx, dev, {
    // The web build in the frame + Expo Go beside it; an SDK without web deps keeps the QR alone.
    url: web ? pub.url : expoGoUrl,
    expoGoUrl: web ? expoGoUrl : undefined,
    tunnel: pub.tunnel,
    inspector: inspection.proxy,
  });
}

/** Final stage — register the preview + announce `preview_ready`. */
function announceReady(ctx: StageCtx, dev: DevServerUp, tun: TunnelUp): void {
  const { sessionId, detection, emit } = ctx;
  ctx.emitProgress('TUNNEL_READY', tun.url);
  previewSvc.registerPreview(sessionId, {
    sessionId,
    devServer: dev.devServer,
    tunnel: tun.tunnel,
    inspector: tun.inspector,
    appServer: ctx.appServer ?? null,
    url: tun.url,
    expoGoUrl: tun.expoGoUrl,
    framework: detection.framework,
    detection,
    cwd: ctx.cwd,
  });
  // Persist port ownership so a FRESH CLI (after a relay restart / hard-kill
  // that orphaned this dev server) can reclaim it instead of dead-ending on
  // "port already in use" (Rafael 2026-07-14). Best-effort; the in-memory
  // registry above is still the primary record for the live process.
  // Un adoptado no se registra como puerto NUESTRO: el registro existe para
  // poder reclamar un huérfano propio, y matar el servidor del usuario en un
  // arranque posterior sería exactamente el daño que se está evitando.
  if (dev.devServer) {
    previewSvc.recordPreviewPort(detection.port, dev.devServer.pid, sessionId, Date.now());
  }
  log.info('preview', `ready: ${detection.framework} at ${tun.url}`);
  // Survives a Box sleep/restart: the next `codeam start` restores it.
  void writeActivePreviewMarker(ctx.rootCwd, detection);
  emit(USER_EVENTS.PREVIEW_READY, {
    url: tun.url,
    framework: detection.framework,
    port: detection.port,
    ...(tun.expoGoUrl ? { expoGoUrl: tun.expoGoUrl } : {}),
  });
}

/**
 * Run one lockfile-derived pre-flight install (npm/yarn for `node_modules/`,
 * composer for `vendor/`) under the install budget. Returns `false` after
 * emitting the terminal `preview_error` when it timed out or failed.
 */
async function runPreflightInstall(
  ctx: StageCtx,
  install: { cmd: string; args: string[] },
  why: string,
): Promise<boolean> {
  const { detection, cwd, emit, emitProgress } = ctx;
  const label = `${install.cmd} ${install.args.join(' ')}`;
  emitProgress('SETUP_RUN', `${label} (pre-flight — ${why})`);
  const result = await previewSvc.runSetupCommand(install.cmd, install.args, cwd, detection.env, {
    timeoutMs: INSTALL_TIMEOUT_MS,
  });
  if (result.status === 'timeout') {
    // The hang BUG 1 guards against: a fresh codespace with no deps stalls
    // the install → the dev server never spawns → the user waits on the
    // spinner forever. Bound it and emit an error so mobile leaves the spinner.
    emit(USER_EVENTS.PREVIEW_ERROR, {
      stage: 'ready_timeout',
      message: `Dependency install (${label}) didn't finish within ${Math.round(INSTALL_TIMEOUT_MS / 1000)}s and was stopped. Run it manually in this project, then try the preview again.`,
    });
    return false;
  }
  if (result.status === 'failed') {
    emit(USER_EVENTS.PREVIEW_ERROR, {
      stage: 'spawn',
      message: `Dependency install failed (${label}, exit ${result.code}). Run it manually in this project and try again.`,
    });
    return false;
  }
  return true;
}

/**
 * Stage 1 — dependency provisioning. The lockfile-aware Node-deps
 * pre-flight plus the agent's `setup_commands` (with the double-install
 * guard). Returns `false` when the pipeline must stop — the failure
 * `preview_error` has already been emitted.
 */
async function provisionDeps(ctx: StageCtx): Promise<boolean> {
  const { detection, cwd, emit, emitProgress } = ctx;

  // 0a. Reusable per-repo `.env`: on a fresh session of a repo we've stored a
  //     `.env` for, restore it BEFORE the dev server (and before ensureEnvFile
  //     generates a fresh one). Never overwrites a `.env` already on disk. Only
  //     runs when the caller passed plugin auth. Best-effort — never blocks.
  if (ctx.projectEnvAuth?.pluginAuthToken) {
    await restoreProjectEnvIfMissing(ctx.rootCwd, {
      sessionId: ctx.sessionId,
      pluginId: ctx.projectEnvAuth.pluginId,
      pluginAuthToken: ctx.projectEnvAuth.pluginAuthToken,
    });
  }

  // 0. Pre-flight: install Node deps if `package.json` exists but
  //    `node_modules/` is missing. Safety net for when the agent's
  //    `setup_commands` doesn't include an install — the dev server
  //    would otherwise crash on first spawn with "Cannot find
  //    module …". Returns null (no-op) when deps already present;
  //    we trust an existing `node_modules/` rather than running a
  //    slow no-op install on every preview boot.
  // A background install started at session start (prewarm) may still be
  // writing node_modules/ — wait for it rather than trusting a half tree.
  await previewSvc.awaitPrewarmInstall();
  const missingDeps = previewSvc.detectMissingNodeDeps(cwd);
  let preflightRan = false;
  if (missingDeps) {
    // yarn isn't guaranteed on a fresh GitHub codespace (node + npm only).
    // If the project uses yarn, install it on demand FIRST — otherwise the
    // pre-flight spawns `yarn install` → ENOENT → exit null →
    // ERR_SPAWN_FAILED "Dependency install failed (yarn install, exit null)"
    // (observed live on a yarn project). We install rather than fall back to
    // npm so the project's real package manager + yarn.lock are honoured.
    if (missingDeps.cmd === 'yarn') {
      const ensured = await previewSvc.ensureYarnInstalled({
        hasYarn: async () => Boolean(await which('yarn', { nothrow: true })),
        installYarn: async () => {
          emitProgress('SETUP_RUN', 'installing yarn (not found on PATH) — npm install -g yarn');
          const r = await previewSvc.runSetupCommand(
            'npm',
            ['install', '-g', '--no-audit', '--no-fund', 'yarn'],
            cwd,
            detection.env,
            { timeoutMs: INSTALL_TIMEOUT_MS },
          );
          return { ok: r.status === 'ok', code: r.code };
        },
      });
      if (!ensured.ok) {
        emit(USER_EVENTS.PREVIEW_ERROR, {
          stage: 'spawn',
          message: `This project uses yarn but yarn isn't installed, and installing it automatically failed (npm install -g yarn, exit ${ensured.code}). Install yarn in this environment and try the preview again.`,
        });
        return false;
      }
    }
    if (!(await runPreflightInstall(ctx, missingDeps, 'node_modules missing'))) return false;
    preflightRan = true;
  }

  // 0b. Same pre-flight for PHP: `composer.json` without `vendor/` →
  //     `composer install`, or the first request fatals on a missing
  //     `vendor/autoload.php`. The Box/codespace image bakes php + composer;
  //     elsewhere composer may be absent, and a PHP app can't boot without
  //     its vendor tree, so say exactly that instead of spawning ENOENT.
  const missingPhpDeps = previewSvc.detectMissingPhpDeps(cwd);
  let composerPreflightRan = false;
  if (missingPhpDeps) {
    if (!(await which('composer', { nothrow: true }))) {
      emit(USER_EVENTS.PREVIEW_ERROR, {
        stage: 'spawn',
        message:
          "This is a PHP project (composer.json) but Composer isn't installed in this environment, so its dependencies (vendor/) can't be installed. Install PHP and Composer, then try the preview again.",
      });
      return false;
    }
    if (!(await runPreflightInstall(ctx, missingPhpDeps, 'vendor/ missing'))) return false;
    composerPreflightRan = true;
  }

  // 1. Setup commands from the agent — but skip any install command
  //    when the pre-flight just installed deps. The agent
  //    occasionally emits `npm install` for a pnpm-lock project (or
  //    vice versa) and running a second install with a different
  //    package manager on top of a just-populated `node_modules/`
  //    crashes — pnpm's `.pnpm/` symlinked layout breaks npm's tree
  //    resolver and npm errors out after ~3 min of ERESOLVE warnings
  //    (observed in prod with `Cannot read properties of null
  //    (reading 'matches')`). Lockfile-based pre-flight detection is
  //    authoritative — the agent's install is at best redundant, at
  //    worst destructive. Non-install setup steps (`prisma generate`,
  //    `prebuild`, etc.) still run.
  // The agent emits setup_commands as either {cmd,args} objects OR bare
  // strings ("npx prisma generate") — the detection prompt's example never
  // pinned the entry shape, so both occur in the wild. Normalize to {cmd,args}
  // here so the loop below never does `undefined.join(...)` on a string entry,
  // which threw inside the detached bring-up → unhandled rejection → a SILENT
  // black-screen preview (observed live on a Prisma/Next.js project whose
  // setup_commands was ["npx prisma generate"]).
  const normalizedSetup = ((detection.setup_commands ?? []) as Array<unknown>)
    .map((entry) => {
      if (typeof entry === 'string') {
        const parts = entry.trim().split(/\s+/).filter(Boolean);
        return { cmd: parts[0] ?? '', args: parts.slice(1) };
      }
      const o = (entry ?? {}) as { cmd?: unknown; args?: unknown };
      return {
        cmd: typeof o.cmd === 'string' ? o.cmd : '',
        args: Array.isArray(o.args) ? o.args.filter((a): a is string => typeof a === 'string') : [],
      };
    })
    .filter((s) => s.cmd.length > 0);
  const agentSetupCommands = normalizedSetup.filter(
    (s) =>
      !(preflightRan && previewSvc.isJsInstallCommand(s.cmd, s.args)) &&
      !(composerPreflightRan && previewSvc.isComposerInstallCommand(s.cmd, s.args)),
  );
  for (const setup of agentSetupCommands) {
    emitProgress('SETUP_RUN', `${setup.cmd} ${setup.args.join(' ')}`);
    // An install command (the agent may emit one for a project the
    // pre-flight didn't cover) gets the generous install budget; a
    // codegen/prebuild step gets the tighter one.
    const timeoutMs =
      previewSvc.isJsInstallCommand(setup.cmd, setup.args) ||
      previewSvc.isComposerInstallCommand(setup.cmd, setup.args)
        ? INSTALL_TIMEOUT_MS
        : SETUP_TIMEOUT_MS;
    const result = await previewSvc.runSetupCommand(setup.cmd, setup.args, cwd, detection.env, {
      timeoutMs,
    });
    if (result.status === 'timeout') {
      emit(USER_EVENTS.PREVIEW_ERROR, {
        stage: 'ready_timeout',
        message: `Setup step (${setup.cmd} ${setup.args.join(' ')}) didn't finish within ${Math.round(timeoutMs / 1000)}s and was stopped.`,
      });
      return false;
    }
    if (result.status === 'failed') {
      emit(USER_EVENTS.PREVIEW_ERROR, {
        stage: 'spawn',
        message: `Setup failed (${setup.cmd} ${setup.args.join(' ')}, exit ${result.code}).`,
      });
      return false;
    }
  }
  return true;
}

/** What stage 2 hands to stage 3. */
interface DevServerUp {
  /** `null` = adoptado: ya estaba corriendo y no lo arrancamos nosotros. */
  devServer: ReturnType<typeof spawn> | null;
  /**
   * Where it really listens (see `served-address.ts`). The detection's port is
   * a guess; forwarding to it put a 502 in front of a healthy Vite on :5174.
   */
  served: ServedAddress;
}

/**
 * Stage 2 — port guard + dev-server spawn + readiness. Returns `null`
 * when the pipeline must stop (terminal event already emitted — which,
 * on the port-race path, is a `preview_ready` reuse, not an error).
 *
 * `extraEnv` is merged LAST into the child's env — it carries what the
 * bring-up itself decided (Expo's `EXPO_PACKAGER_PROXY_URL`), which must
 * win over anything the detection or the parent env happen to carry.
 */
async function startDevServer(
  ctx: StageCtx,
  extraEnv: Record<string, string> = {},
): Promise<DevServerUp | null> {
  const { sessionId, detection, cwd, emit, emitProgress } = ctx;

  // 2. Spawn the dev server.
  //    Rewrite `npx <bin>` to the direct binary path NOW (after
  //    the optional pre-flight install) — `node_modules/.bin/<bin>`
  //    is guaranteed to exist by this point if it's going to exist
  //    at all. See `normalizeDetectionForSpawn` for why bypassing
  //    npx matters: npm 11's `npm exec` fork-exec's the underlying
  //    binary and the parent dies with exitCode=0 while the child
  //    runs orphaned, fooling the spawn watcher into bailing
  //    immediately with ERR_SPAWN_FAILED.
  // Guard: the detected port must be FREE before we spawn. If something is
  // already listening on it (a stale process, another dev server, a leftover
  // from a prior run), our dev server can't bind it AND — worse — the tunnel
  // forwards to that squatter, serving someone else's content under the
  // preview URL (observed live: a leftover `http.server` on :3000 served a
  // /tmp directory listing through the tunnel). Fail fast with an actionable
  // error instead of tunnelling the wrong process.
  if (await previewSvc.isPortListening(detection.port)) {
    // Race-condition safety: if the port is already ours (a live devServer
    // registered in activePreviews for this session), treat it as a reuse
    // rather than an error — a second preview_start arrived while our server
    // was already up (or the top-of-run guard above was bypassed because
    // exitCode had already been set by the time we checked it).
    const raceExisting = previewSvc.activePreviews.get(sessionId);
    if (raceExisting && raceExisting.devServer?.exitCode == null) {
      log.info(
        'preview',
        `port race: reusing running preview for session=${sessionId} url=${raceExisting.url}`,
      );
      emitProgress('READY_DETECTED', 'reusing running preview');
      emit(USER_EVENTS.PREVIEW_READY, {
        url: raceExisting.url,
        framework: raceExisting.framework,
        port: detection.port,
        ...(raceExisting.expoGoUrl ? { expoGoUrl: raceExisting.expoGoUrl } : {}),
      });
      return null;
    }
    // The port is held by OUR OWN prior preview for this session whose
    // parent process has already exited (exitCode !== null) but whose
    // worker children are still bound to the port (orphaned). This is the
    // "re-spawn on a port the same process already holds" case: reclaim it
    // — group-kill the stale tree, drop the registry entry, and wait
    // (bounded) for the port to actually release — then fall through and
    // re-spawn cleanly instead of failing with EADDRINUSE.
    if (raceExisting) {
      log.info(
        'preview',
        `reclaiming stale preview holding port ${detection.port} for session=${sessionId} (exit=${raceExisting.devServer?.exitCode})`,
      );
      await previewSvc.killPreview(sessionId);
      const freeDeadline = Date.now() + 4_000;
      while ((await previewSvc.isPortListening(detection.port)) && Date.now() < freeDeadline) {
        await new Promise((r) => setTimeout(r, 200));
      }
      if (await previewSvc.isPortListening(detection.port)) {
        // Our own teardown didn't free it in time — surface the actionable
        // error rather than spawn into a guaranteed EADDRINUSE.
        emit(USER_EVENTS.PREVIEW_ERROR, {
          stage: 'spawn',
          message: `Port ${detection.port} is still in use after stopping the previous preview. Wait a moment and try again.`,
        });
        return null;
      }
      // Port freed — continue to the spawn below.
    } else if (previewSvc.reclaimOwnOrphanPort(detection.port)) {
      // Not in THIS process's in-memory registry, but the persistent registry
      // says this port is OUR dev server orphaned by a prior CLI (relay
      // restart / hard-kill). We just SIGTERM'd our own group — wait (bounded)
      // for the OS to release the port, then fall through and re-spawn.
      // Rafael's exact complaint: reopening the app → "el puerto ya está
      // siendo usado" → had to ask the agent to close it. Now it self-heals.
      log.info('preview', `reclaimed own cross-restart orphan on port ${detection.port}`);
      const freeDeadline = Date.now() + 4_000;
      while ((await previewSvc.isPortListening(detection.port)) && Date.now() < freeDeadline) {
        await new Promise((r) => setTimeout(r, 200));
      }
      if (await previewSvc.isPortListening(detection.port)) {
        emit(USER_EVENTS.PREVIEW_ERROR, {
          stage: 'spawn',
          message: `Port ${detection.port} is still in use after stopping the previous preview. Wait a moment and try again.`,
        });
        return null;
      }
      // Port freed — continue to the spawn below.
    } else {
      /**
       * Algo que no hemos registrado como nuestro tiene el puerto.
       *
       * ⚠️ Antes esto era un callejón sin salida: «Port N is already in use by
       * another process. Stop whatever is listening…». Esa rama asumía
       * «ajeno», y el caso MUCHO más frecuente es el contrario — el dev server
       * del propio proyecto, arrancado por el agente o a mano en una terminal.
       * Eso no es ajeno: es exactamente lo que se quiere previsualizar. Un
       * usuario se quedó atascado ahí (replay de PostHog, 2026-08-29).
       *
       * Así que se le PREGUNTA al puerto qué sirve. Si es una app, se adopta y
       * se tunela. Si es un listado de directorios —el `http.server` olvidado
       * en `:3000` que motivó el error original— o cualquier otra cosa, se
       * falla como antes: tunelar eso publicaría los ficheros del usuario
       * creyendo que es su app.
       */
      const verdict = await previewSvc.canAdoptPort(detection.port);
      if (verdict.adopt) {
        log.info('preview', `adopting the dev server already serving on port ${detection.port}`);
        emitProgress('READY_DETECTED', `adopted the server already on port ${detection.port}`);
        // `devServer: null` = adoptado. No es nuestro, así que parar el
        // preview no lo mata.
        return {
          devServer: null,
          served: await resolveServedAddress('', detection.port),
        };
      }

      emit(USER_EVENTS.PREVIEW_ERROR, {
        stage: 'spawn',
        message:
          verdict.reason === 'directory-listing'
            ? `Port ${detection.port} is serving a directory listing, not your app — that's usually a leftover \`python -m http.server\`. Stop it and try the preview again.`
            : `Port ${detection.port} is already in use by something that isn't a dev server, so the preview can't start there. Stop whatever is listening on port ${detection.port} and try again.`,
      });
      return null;
    }
  }

  // Make the framework's dev server trust our Cloudflare tunnel domains
  // (Next `allowedDevOrigins` / Vite `server.allowedHosts`) BEFORE it spawns —
  // otherwise a login/API request from the public tunnel URL is rejected as a
  // cross-origin dev request (Rafael, 2026-08-04). Best-effort + crash-safe:
  // the user's config is moved aside, never mutated, and restored on teardown.
  await applyPreviewHostAllow(cwd);

  const isExpo = detection.framework === 'Expo';
  const normalized = normalizeDetectionForSpawn(detection, cwd);
  // Expo: never `--tunnel` (that's Expo's shared-account ngrok — see
  // `./expo.ts`), and pin `--port` so Metro binds the port OUR tunnel fronts.
  const spawnable: PreviewDetection = isExpo
    ? {
        ...normalized,
        args: previewSvc.expoSpawnArgs(normalized.command, normalized.args, detection.port),
      }
    : normalized;
  emitProgress('BOOT_SEQUENCE', `${spawnable.command} ${spawnable.args.join(' ')}`);
  const devServer = spawn(spawnable.command, spawnable.args, {
    cwd,
    // PYTHONUNBUFFERED: Python block-buffers stdout into a pipe, so a
    // `python3 -m http.server` (what the detector picks for a plain HTML site)
    // never shows its "Serving HTTP on … (http://0.0.0.0:8000/)" line while it
    // already serves — every such preview ended in a 120 s ready_timeout
    // (codeagent-nczt.9). First, so the project's own env can still override it.
    env: {
      PYTHONUNBUFFERED: '1',
      ...process.env,
      ...previewSvc.npmCacheOverride(),
      ...(spawnable.env ?? {}),
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    // POSIX: lead a new process group so teardown can SIGTERM the whole
    // tree. Dev servers fork worker children that bind the port; killing
    // only the direct child orphans them and leaks the port, so the next
    // preview_start hits EADDRINUSE on a port we already hold. Group-kill
    // (killProcessTree) reaps the workers too. Windows has no process
    // groups — leave detached off there (direct kill is the only option).
    detached: process.platform !== 'win32',
  });
  // Without a listener a failed exec (`spawn .venv/bin/python ENOENT`) is an
  // uncaughtException, and the exit code it leaves (-2) read to the user as
  // "may need a database" (codeagent-hz3h). Keep it to name the real cause.
  let spawnError: NodeJS.ErrnoException | null = null;
  devServer.on('error', (err: NodeJS.ErrnoException) => {
    spawnError = err;
  });
  emitProgress('BIND_PORT', String(detection.port));
  emitProgress('WAITING_FOR_READY', detection.ready_pattern);
  // Bounded tail of the dev server's stdout+stderr so a `preview_failed`
  // event can carry the REAL reason the server never came up (e.g. an
  // "Unable to connect to the database" loop) instead of a black screen.
  let outputTail = '';
  // Expo: the detect prompt's `ready_pattern` is a guess about interactive
  // output ("Metro waiting"…) that a non-TTY Expo never prints. What it DOES
  // print once Metro is bound is `Waiting on http://localhost:<port>` and
  // `Logs for your project will appear below`; gate on those, keeping the AI
  // pattern only as an extra alternative. The manifest probe below is the
  // authoritative signal — these lines just get there a beat sooner.
  const readyRe = isExpo
    ? new RegExp(
        `(?:${compileReadyPattern(detection.ready_pattern).source})|Waiting on http:\\/\\/localhost:${detection.port}|Logs for your project will appear below`,
        'i',
      )
    : compileReadyPattern(detection.ready_pattern);
  // Additive port-listening fallback (BUG 1) for the framework that
  // hit the hang in prod: Next.js prints `▲ Next.js 14.x` /
  // `- Local: http://localhost:3000` rather than a literal "ready"
  // line, so a slightly-off `ready_pattern` stalled WAITING_FOR_READY
  // for the full 120 s while the server was already listening. The
  // regex stays primary; the probe only catches its misses. Scoped to
  // Next.js and Expo (generic frameworks keep the reliable regex) to
  // avoid flipping ready before the real signal lands.
  // Expo's probe is stricter than "port listening": it asks Metro for the
  // manifest the way Expo Go does (`GET /` + `expo-platform: ios`) and needs
  // a 2xx — a bound port that still 5xx's mid-boot isn't ready.
  const isNextJs = /next/i.test(detection.framework);
  // Every other framework: ready once the server's OWN announced local URL
  // answers. The agent's pattern embeds its port guess, so a wrong guess
  // (5173 for a Vite pinned to 5174) never matches and an Nx app sat in
  // WAITING_FOR_READY for the full 6 minutes while serving (QA Box,
  // 2026-09-25). An announced URL is the server's own word, not a guess.
  const portProbe = isExpo
    ? () => previewSvc.waitForExpoManifest(detection.port, { timeoutMs: 1_000, intervalMs: 250 })
    : isNextJs
      ? () => previewSvc.waitForPortListening(detection.port, { timeoutMs: 1_000, intervalMs: 250 })
      : () => announcedPortListening(outputTail);
  const outcome = await waitForDevServerReady(devServer, readyRe, {
    timeoutMs: devServerReadyTimeoutMs(detection),
    onChunk: (s) => {
      // Keep a generous window: when a task runner (Nx, Turbo, npm
      // workspaces) fails a dependency task, the REAL error prints
      // BEFORE the terse summary line, so a small tail captures only
      // the unhelpful "N tasks failed · run with --verbose" footer.
      // 16 KB reliably includes the failing task's own stderr.
      outputTail = (outputTail + s).slice(-16_000);
    },
    portProbe,
  });
  if (outcome.kind === 'exited') {
    // The dev server's parent exited, but it may have fork-exec'd a
    // worker that's still bound to the port — group-kill reaps it so the
    // next preview_start doesn't hit EADDRINUSE on a port we leaked.
    previewSvc.killProcessTree(devServer, 'SIGTERM');
    emit(USER_EVENTS.PREVIEW_ERROR, {
      stage: 'spawn',
      message:
        describeSpawnFailure(spawnError, spawnable.command, path.relative(ctx.rootCwd, cwd)) ??
        `The dev server exited (code ${outcome.code}) before it was ready. It may need a database or other services.`,
      stderrTail: stripAnsi(outputTail).slice(-8000),
    });
    return null;
  }
  if (outcome.kind === 'timeout') {
    previewSvc.killProcessTree(devServer, 'SIGTERM');
    emit(USER_EVENTS.PREVIEW_ERROR, {
      stage: 'ready_timeout',
      message:
        "The dev server didn't become ready in time. It may be stuck waiting on a database or other service.",
      stderrTail: stripAnsi(outputTail).slice(-8000),
    });
    return null;
  }
  const served = await resolveServedAddress(outputTail, detection.port);
  if (served.port !== detection.port || served.host !== '127.0.0.1') {
    log.info(
      'preview',
      `dev server serves on ${served.host}:${served.port} (detection said :${detection.port})`,
    );
  }
  emitProgress('READY_DETECTED', `port ${served.port}`);
  return { devServer, served };
}

/** What stage 3 hands back for registration. */
interface TunnelUp {
  url: string;
  /** Expo: the `exps://` link Expo Go opens, beside the web preview in `url`. */
  expoGoUrl?: string;
  /** The cloudflared child fronting the dev server (or the inspector proxy). */
  tunnel: ReturnType<typeof spawn>;
  /**
   * El proxy del inspector, cuando se pudo levantar.
   *
   * `null` significa camino directo — o porque es Expo sin build web (solo el
   * QR de Expo Go: no hay DOM), o porque el proxy no arrancó y se cayó al
   * camino de siempre. Hay que cerrarlo al parar el preview.
   */
  inspector: InspectorProxy | null;
}

/**
 * Stage 3 — public URL for a dev server that is already up. Interposes the
 * inspector proxy, then {@link bringUpPublicUrl}. Returns `null` when the
 * pipeline must stop (error emitted, dev server killed).
 */
const MAX_TUNNEL_ATTEMPTS = 3;

async function establishTunnel(ctx: StageCtx, dev: DevServerUp): Promise<TunnelUp | null> {
  const { detection, emit, emitProgress } = ctx;
  const { devServer } = dev;

  // 4. Tunnel.
  emitProgress('TUNNEL_STARTING', 'cloudflared quick tunnel');

  // ALWAYS a Cloudflare Quick Tunnel — the same public-URL path for
  // codespaces, self-hosted boxes, and local CLIs, so the preview
  // behaves identically everywhere. We deliberately do NOT use GitHub
  // Codespaces port-forwarding (it required CODESPACE_NAME, which the
  // detached CLI env doesn't carry, and split behaviour by environment).
  /**
   * El proxy del inspector se interpone AQUÍ, y solo aquí.
   *
   * Antes de que se decida el túnel, porque lo único que cambia es QUÉ PUERTO
   * recibe: `cloudflared` apunta al proxy y el proxy al dev server. Si no
   * arranca, `port` es el del dev server y todo lo de abajo es byte por byte
   * lo de siempre. (Expo no pasa por aquí: su túnel se levanta ANTES del dev
   * server, en `runExpoBringUp`, que pone el suyo cuando hay build web.)
   *
   * ⚠️ Va después de la readiness a propósito. La readiness se mide contra el
   * dev server (`ready_pattern` + la sonda TCP), nunca contra el proxy: así el
   * inspector no puede hacer que un preview sano parezca roto.
   */
  const inspection = await bringUpInspector(dev.served.port, {
    targetHost: dev.served.host,
    log: (m) => log.info('preview', m),
  });

  const pub = await bringUpPublicUrl(ctx, inspection.port);
  if (!pub.ok) {
    // Solo se mata lo que arrancamos nosotros: un adoptado es el servidor
    // del usuario y matarlo sería el daño que la adopción evita.
    if (devServer) previewSvc.killProcessTree(devServer, 'SIGTERM');
    emit(USER_EVENTS.PREVIEW_ERROR, { stage: 'tunnel', message: pub.message });
    return null;
  }
  return { url: pub.url, tunnel: pub.tunnel, inspector: inspection.proxy };
}

/** A public https URL fronting a local port, and the connector serving it. */
type PublicUrlOutcome =
  { ok: true; url: string; tunnel: ReturnType<typeof spawn> } | { ok: false; message: string };

/**
 * "Get me a public https URL for local port N" — the tunnel bring-up proper,
 * independent of WHEN it runs relative to the dev server. Non-Expo frameworks
 * call it after readiness (`establishTunnel`); Expo calls it BEFORE spawning
 * Metro (`runExpoBringUp`), because Expo reads the URL from its env at start.
 *
 * Named tunnel preferred, then up to {@link MAX_TUNNEL_ATTEMPTS} quick-tunnel
 * attempts. Never throws; emits only TUNNEL_STARTING progress — the caller
 * owns the terminal `preview_error` (it knows what else to tear down).
 */
async function bringUpPublicUrl(ctx: StageCtx, tunnelPort: number): Promise<PublicUrlOutcome> {
  const { emitProgress } = ctx;

  let bin: string;
  try {
    bin = await previewSvc.resolveCloudflared();
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }

  // Cloudflare Quick Tunnels occasionally fail to register or are slow
  // to propagate DNS (the user hit this as an intermittent
  // ERR_TUNNEL_FAILED that "worked on the Nth manual retry"). A FRESH
  // tunnel almost always succeeds, so we auto-retry the whole bring-up
  // (spawn → URL → registered) up to 3 times with a new connector +
  // hostname each attempt, instead of surfacing the first miss to the
  // user. Each attempt's cloudflared child is killed before the next so
  // we never leak orphaned connectors.
  let tunnel: ReturnType<typeof spawn> | null = null;
  let parsedUrl: string | null = null;
  let lastTunnelErr = 'cloudflared did not emit a URL within 45s';

  // Named tunnel FIRST when the backend provisioned one. It lives under
  // our own zone (*.preview.codeagent-mobile.com), which ISP/security
  // resolvers serve reliably — unlike *.trycloudflare.com, which ANTEL
  // (and many others) resolve only intermittently, the root cause of the
  // -1003 the user hit. Delivered via env for BOTH surfaces: the
  // codespace bootstrap exports it; the host-agent exports it into the
  // child. On ANY failure we fall through to the quick-tunnel loop below.
  //
  // ⚠️ The env is no longer the ONLY source. A fleet box, a self-hosted host
  // and the shared demo session never got these exported — only the codespace
  // bootstrap does — so they rode the quick tunnel on every preview
  // (codeagent-xsot). `resolveNamedTunnel` falls back to asking the backend to
  // mint one on demand, and answers null (never throws) when there is none, so
  // the quick-tunnel loop below stays the safety net.
  const named = await resolveNamedTunnel(
    {
      sessionId: ctx.sessionId,
      pluginId: ctx.projectEnvAuth?.pluginId ?? '',
      pluginAuthToken: ctx.projectEnvAuth?.pluginAuthToken ?? '',
    },
    fetchNamedPreviewTunnel,
  );
  const namedToken = named?.token;
  const namedHostname = named?.hostname;
  if (namedToken && namedHostname) {
    try {
      emitProgress('TUNNEL_STARTING', `named tunnel ${namedHostname}`);
      const candidate = await previewSvc.spawnNamedTunnel(bin, namedToken, tunnelPort);
      const outcome = await previewSvc.awaitTunnelRegistered(
        candidate,
        namedHostname,
        TUNNEL_REGISTER_DEADLINE_MS,
      );
      if (outcome.kind === 'registered') {
        log.info('preview', `named tunnel registered: ${outcome.url}`);
        tunnel = candidate;
        parsedUrl = outcome.url;
      } else {
        log.info(
          'preview',
          'named tunnel did not register within 45s — falling back to quick tunnel',
        );
        killQuiet(candidate);
      }
    } catch (e) {
      log.info(
        'preview',
        `named tunnel failed (${(e as Error).message}) — falling back to quick tunnel`,
      );
    }
  }

  for (let attempt = 1; attempt <= MAX_TUNNEL_ATTEMPTS && !parsedUrl; attempt += 1) {
    if (attempt > 1) {
      emitProgress(
        'TUNNEL_STARTING',
        `cloudflared quick tunnel (retry ${attempt}/${MAX_TUNNEL_ATTEMPTS})`,
      );
    }
    const candidate = spawn(bin, ['tunnel', '--url', `http://localhost:${tunnelPort}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // Wait for BOTH the URL and the registered-connection line (the
    // event-driven helper resolves straight off the child's output —
    // see tunnel-bringup.ts for why we don't DNS-probe from here).
    const outcome = await previewSvc.awaitTunnelRegistered(
      candidate,
      null,
      TUNNEL_REGISTER_DEADLINE_MS,
    );
    if (outcome.kind === 'registered') {
      log.info('preview', `cloudflared tunnel registered: ${outcome.url}`);
      tunnel = candidate;
      parsedUrl = outcome.url;
    } else {
      lastTunnelErr = outcome.sawUrl
        ? 'cloudflared did not register a tunnel connection within 45s'
        : 'cloudflared did not emit a URL within 45s';
      killQuiet(candidate);
    }
  }
  if (!parsedUrl || !tunnel) {
    return {
      ok: false,
      message: `Tunnel did not become reachable after ${MAX_TUNNEL_ATTEMPTS} attempts (${lastTunnelErr}). Cloudflare Quick Tunnels occasionally fail to register — please retry.`,
    };
  }
  return { ok: true, url: parsedUrl, tunnel };
}

/**
 * The user-facing reason a dev server never started because its executable
 * could not be run at all — null when the process did start (its own exit
 * code and output tell the story then).
 */
export function describeSpawnFailure(
  err: NodeJS.ErrnoException | null,
  command: string,
  relDir: string,
): string | null {
  if (!err) return null;
  const where = relDir ? `the "${relDir}" folder` : 'the project root';
  if (err.code === 'ENOENT') {
    return (
      `Couldn't start the dev server: "${command}" was not found in ${where}. ` +
      'If the app lives in a subfolder, its "cwd" must point there; otherwise install the tool and try again.'
    );
  }
  if (err.code === 'EACCES') {
    return `Couldn't start the dev server: "${command}" in ${where} is not executable.`;
  }
  return `Couldn't start the dev server "${command}": ${err.message}`;
}
