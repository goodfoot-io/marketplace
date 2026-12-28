/**
 * Walk the transformed Vite input graph with phase-scoped observations.
 *
 * @summary Walk the transformed Vite input graph with phase-scoped observations.
 */
import fsp from 'node:fs/promises';
import { createRequire, isBuiltin } from 'node:module';
import path from 'node:path';
import { parseAst } from 'vite';
import type { TestProject } from 'vitest/node';
import { scopeDeclarations } from './declarations.ts';
import { errorMessage } from './errors.ts';
import { filesystemMetadata, physicalPath } from './filesystem-batch.ts';
import { moduleEdges, sourceEdges } from './host-graph.ts';
import { profileCount, profileSpan } from './profile.ts';
import type { SpecifierPacks } from './specifier-pack.ts';

/** The Vite server Vitest runs on. */
type ViteDevServer = TestProject['vite'];
type DevEnvironment = ViteDevServer['environments'][string];
/** The part of a Vitest `TestSpecification` the walk reads. */
type GraphSpecification = { moduleId: string; project: { vite: Pick<ViteDevServer, 'environments'> } };
/** Observed installed external member, repository-local path or outside-root classification. */
export type LocalClassification =
  | { external: string; relative: null; outside: false }
  | { external: null; relative: string | null; outside: boolean };
/**
 * Fresh-phase physical classification/stat observations; cached observations never freeze filesystem contents.
 * `resolution` names the window in which resolved imports may be shared: a phase that follows code which could
 * have created files (global setup, tests, an earlier run) uses a new one, so every import is resolved again.
 */
export type WalkCache = {
  classify: Map<string, LocalClassification>;
  signature: Map<string, string>;
  resolution: number;
};
type ModuleEdges = { dependencies: (string | null)[]; declaredGlobs: string[] };
/**
 * A module's import specifiers for one stat signature. `specifiers` are what its transform named (resolved IDs, valid only
 * in `resolution`) or a pack entry's source specifiers; `source` is the source specifiers proven equivalent, or null;
 * `dependencies` are the resolutions made in `resolution`, when already made.
 */
type ModuleSpecifiers = {
  specifiers: string[];
  unresolved: boolean;
  source: string[] | null;
  resolution: number;
  dependencies: (string | null)[] | null;
};
/** Discovered repository-local inputs, installed external members and explicit dynamic-domain globs. */
export type InputGraph = { files: string[]; externalPaths: string[]; declared: string[] };

const moduleSpecifiers = new WeakMap<DevEnvironment, Map<string, Promise<ModuleSpecifiers>>>();
const resolvedEdges = new WeakMap<DevEnvironment, { resolution: number; edges: Map<string, Promise<ModuleEdges>> }>();
let lastResolution = 0;

/**
 * Open a new resolution window: phases created with it resolve every import again rather than reuse earlier resolutions.
 *
 * @returns Resolution window identifier, unique in this process.
 */
export function newResolution(): number {
  lastResolution++;
  return lastResolution;
}
const resolvedSignatures = new WeakMap<DevEnvironment, Map<string, string>>();

/**
 * Vite's test environment can vary by pool; SSR is the transformation fallback.
 *
 * @param specification - Current test module/project Vite environment.
 * @returns Vitest test environment or SSR fallback.
 */
function testEnvironment(specification: GraphSpecification) {
  const environments = specification.project.vite.environments;
  return environments.__vitest__ ?? environments.ssr;
}

/**
 * Create fresh phase-scoped observation maps. Cached realpath/lstat observations do not prevent concurrent filesystem changes; later phases revalidate.
 *
 * @param resolution - Resolution window the phase shares resolved imports within; defaults to a new one.
 * @returns Empty path-classification and stat-signature maps.
 */
export function createWalkCache(resolution: number = newResolution()): WalkCache {
  return { classify: new Map(), signature: new Map(), resolution };
}

/**
 * Asynchronous realpath + repo-relative/external classification of `pathname`, memoized per phase.
 *
 * @param root - Physical repository root.
 * @param pathname - Path to observe.
 * @param cache - Phase-scoped classification observations.
 * @returns Installed external path, repository-relative file or outside-repository classification.
 * @throws On realpath failure.
 */
async function classifyLocalFile(root: string, pathname: string, cache: Map<string, LocalClassification>) {
  let result = cache.get(pathname);
  if (result) return result;
  const file = await physicalPath(pathname);
  if (file.split(path.sep).includes('node_modules')) {
    result = { external: file, relative: null, outside: false };
  } else {
    const relative = path.relative(root, file);
    const outside = !relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
    result = { external: null, relative: outside ? null : relative.split(path.sep).join('/'), outside };
  }
  cache.set(pathname, result);
  return result;
}

/**
 * Whether `id` is one of oxc's runtime helpers that Rolldown serves from its native binding, such as the
 * `usingCtx` helper it injects when lowering `using` declarations. Rolldown names them
 * `\0@oxc-project+runtime@<version>/helpers/...`, or `/@id/__x00__@oxc-project+runtime@...` as a URL.
 * Their bytes come from the installed binding, which the `vite` toolchain closure always hashes
 * (vite → rolldown → its platform binding), so they are toolchain inputs rather than untracked virtual modules.
 *
 * @param id - Resolved module id or import URL.
 * @returns True for an embedded oxc runtime helper.
 */
export function bundlerHelperModule(id: string) {
  return /^(?:\0|\/@id\/__x00__)@oxc-project\+runtime@[^/]+\/helpers\//.test(id);
}

async function localFile(
  root: string,
  id: unknown,
  externalPaths: Set<string>,
  cache: Map<string, LocalClassification>
) {
  if (typeof id === 'string' && bundlerHelperModule(id)) return null;
  if (typeof id !== 'string' || id.startsWith('\0') || id.startsWith('virtual:') || id.startsWith('/@id/')) {
    throw new Error(`untracked virtual test dependency: ${String(id)}`);
  }
  const pathname = id.replace(/[?#].*$/, '');
  if (!path.isAbsolute(pathname)) throw new Error(`unresolved test dependency: ${id}`);
  const result = await classifyLocalFile(root, pathname, cache);
  if (result.external) {
    externalPaths.add(result.external);
    return null;
  }
  if (result.outside) throw new Error(`test dependency outside repository: ${id}`);
  return result.relative;
}

function cloudflareRuntimeModule(id: string) {
  return (
    id === 'cloudflare:workers' ||
    id === 'cloudflare:test' ||
    /^\/?(?:@id\/__x00__|\0)cloudflare:test-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)
  );
}

async function resolveImport(
  environment: DevEnvironment,
  imported: string,
  importer: string,
  opaqueImports: Set<string>
): Promise<string | null> {
  // The pool synthesizes cloudflare:test with a fresh UUID for every Vitest
  // invocation. Its code comes from the versioned pool package; the caller
  // must hash the installed pool package and any Worker entrypoint/config read by it.
  if (isBuiltin(imported) || cloudflareRuntimeModule(imported) || bundlerHelperModule(imported)) return null;
  // Vite represents files outside the project root as /@fs/<absolute path>.
  // Compare the physical path before asking Vite to resolve generated outputs.
  if (imported.startsWith('/@fs/')) {
    const physical = imported.slice('/@fs'.length).replace(/[?#].*$/, '');
    if (opaqueImports.has(physical)) return null;
  }
  if (path.isAbsolute(imported) && opaqueImports.has(imported.replace(/[?#].*$/, ''))) return null;
  if (imported.startsWith('.')) {
    const physical = path.resolve(path.dirname(importer), imported.replace(/[?#].*$/, ''));
    if (opaqueImports.has(physical)) return null;
    const resolved = await environment.pluginContainer.resolveId(imported, importer);
    if (!resolved?.id) throw new Error(`unresolved test import ${imported} from ${importer}`);
    return cloudflareRuntimeModule(resolved.id) ? null : resolved.id;
  }
  // The module's id keeps the request query (`?raw`, `?url`) that decides
  // whether it is a leaf input; `file` drops it.
  const module = await environment.moduleGraph.getModuleByUrl(imported);
  let id = module?.id ?? module?.file;
  if (!id) id = (await environment.pluginContainer.resolveId(imported, importer))?.id;
  if (!id) throw new Error(`unresolved test import ${imported} from ${importer}`);
  if (!path.isAbsolute(id) && !id.startsWith('\0') && !id.startsWith('virtual:') && !id.startsWith('/@id/')) {
    id = createRequire(importer).resolve(id);
  }
  return cloudflareRuntimeModule(id) || bundlerHelperModule(id) ? null : id;
}

/**
 * Raw assets, data files and native addons are inputs, not modules with further imports. Vite can hand back their source text for transformRequest, which is not JavaScript. Any other request must transform and parse, or the walk throws.
 *
 * @param id - Resolved request ID retaining query semantics.
 * @param relative - Repository-relative physical file path.
 * @returns Whether request query or file extension is a non-module leaf input.
 */
function leafRequest(id: string, relative: string) {
  return /[?&](?:raw|url|inline)(?:[&=]|$)/.test(id) || /\.(?:sql|json|md|txt|wasm|css|html|svg|node)$/.test(relative);
}

async function statSignature(file: string) {
  const stat = await filesystemMetadata(() => fsp.lstat(file, { bigint: true }));
  return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/**
 * Reuse one phase-scoped stat observation; memoization does not establish immutable filesystem contents.
 *
 * @param file - Physical file path.
 * @param cache - Phase-scoped stat signature map.
 * @returns Observed inode/size/mtime/ctime signature.
 * @throws On filesystem stat failure.
 */
async function cachedStatSignature(file: string, cache: Map<string, string>) {
  let signature = cache.get(file);
  if (signature === undefined) {
    signature = await statSignature(file);
    cache.set(file, signature);
  }
  return signature;
}

async function sourceSpecifiers(absolute: string) {
  try {
    return await sourceEdges(absolute);
  } catch {
    return null;
  }
}

function sameEdges(left: (string | null)[], right: (string | null)[]) {
  const normalize = (edges: (string | null)[]) => [...new Set(edges.filter((edge) => edge !== null))].sort();
  const a = normalize(left);
  const b = normalize(right);
  return a.length === b.length && a.every((edge, index) => edge === b[index]);
}

/**
 * Discover transformed physical input edges without evaluating test modules; unsafe or unresolved inputs throw, and the enclosing runner may turn that failure into a cache miss.
 *
 * @param specification - Test module and current Vite project environment.
 * @param repositoryRoot - Repository root bounding local inputs.
 * @param options - Declared extra roots, opaque outputs, dynamic domains and phase observations.
 * @param options.roots - Extra original module roots; defaults to the test module.
 * @param options.opaqueImports - Generated outputs whose declared build inputs are fingerprinted instead.
 * @param options.dynamicImports - Declared dependency globs for nonliteral imports.
 * @param options.cache - Shared observations scoped to this fingerprint phase.
 * @param options.persist - Cross-process specifier packs and the transform-environment key their entries are valid under.
 * @param options.persist.packs - Session-scoped specifier packs.
 * @param options.persist.environmentKey - Digest of the transform environment the entries are valid under.
 * @returns Sorted local files, external installed paths and declared dynamic-domain globs.
 * @throws For unsafe/unmapped/virtual input, unsupported environment, unresolved import or parse/transform failure.
 */
export async function collectInputGraph(
  specification: GraphSpecification,
  repositoryRoot: string,
  options: {
    roots?: string[];
    opaqueImports?: string[];
    dynamicImports?: Record<string, string[]>;
    cache?: WalkCache;
    persist?: { packs: SpecifierPacks; environmentKey: string };
  } = {}
): Promise<InputGraph> {
  const root = await physicalPath(repositoryRoot);
  const opaqueImports = new Set<string>();
  for (const relative of options.opaqueImports ?? []) {
    if (path.isAbsolute(relative) || relative.split(/[\\/]/).includes('..')) {
      throw new Error(`unsafe opaque test import: ${relative}`);
    }
    const absolute = path.resolve(root, relative);
    if (!absolute.startsWith(`${root}${path.sep}`)) throw new Error(`unsafe opaque test import: ${relative}`);
    opaqueImports.add(absolute);
  }
  const environment = testEnvironment(specification);
  if (!environment?.transformRequest || !environment.moduleGraph) {
    throw new Error(`no Vite dependency graph for ${specification.moduleId}`);
  }
  let specifierCache = moduleSpecifiers.get(environment);
  if (!specifierCache) {
    specifierCache = new Map();
    moduleSpecifiers.set(environment, specifierCache);
  }
  let signatures = resolvedSignatures.get(environment);
  if (!signatures) {
    signatures = new Map();
    resolvedSignatures.set(environment, signatures);
  }
  const opaqueKey = [...opaqueImports].sort().join('\0');
  const dynamicImportDeclarations = options.dynamicImports ?? {};
  const cache = options.cache ?? createWalkCache();
  let resolved = resolvedEdges.get(environment);
  if (resolved?.resolution !== cache.resolution) {
    // Earlier windows' resolutions are never reused; drop them.
    resolved = { resolution: cache.resolution, edges: new Map() };
    resolvedEdges.set(environment, resolved);
  }
  const window = resolved.edges;
  const roots = options.roots ?? [specification.moduleId];
  const pending = roots.map((entry) => (path.isAbsolute(entry) ? entry : path.resolve(root, entry)));
  const files = new Set<string>();
  // A file reached as a leaf and also as a module must still have its module
  // edges walked, so inputs and walked modules are tracked separately.
  const walked = new Set<string>();
  const externalPaths = new Set<string>();
  const declared = new Set<string>();
  // Visit the import graph one frontier at a time: modules in a frontier transform and resolve
  // concurrently, while the membership checks below run synchronously between awaits.
  const visit = async (id: string): Promise<string[]> => {
    const relative = await localFile(root, id, externalPaths, cache.classify);
    if (relative === null) return [];
    files.add(relative);
    if (leafRequest(id, relative) || walked.has(relative)) return [];
    walked.add(relative);
    const absolute = path.join(root, relative);
    // A changed file signature makes a cached transform stale even under the
    // same edgeKey history; invalidate it in the environment before re-reading.
    const signature = await profileSpan(
      'graph.statSignature',
      () => cachedStatSignature(absolute, cache.signature),
      'concurrent'
    );
    if (signatures.get(absolute) !== signature) {
      signatures.set(absolute, signature);
      const modules = environment.moduleGraph.getModulesByFile?.(absolute);
      if (modules) {
        for (const mod of modules) environment.moduleGraph.invalidateModule?.(mod);
      }
    }
    const edgeKey = `${opaqueKey}\0${absolute}\0${signature}`;
    let edges = window.get(edgeKey);
    if (!edges) {
      const resolveAll = (requested: string[]) =>
        Promise.all(
          requested.map((imported) =>
            profileSpan(
              'graph.resolve',
              () => resolveImport(environment, imported, absolute, opaqueImports),
              'concurrent'
            )
          )
        );
      const transform = async (): Promise<ModuleSpecifiers> => {
        profileCount('graph.transforms');
        const transformed = await profileSpan(
          'graph.transform',
          () => environment.transformRequest(absolute),
          'concurrent'
        );
        if (!transformed) throw new Error(`cannot transform test dependency: ${relative}`);
        let tree: ReturnType<typeof parseAst>;
        try {
          tree = parseAst(transformed.code);
        } catch (error) {
          throw new Error(`cannot parse transformed dependency ${relative}: ${errorMessage(error)}`);
        }
        const found = moduleEdges(tree);
        const unresolved = found.unresolved;
        const specifiers = [...(transformed.deps ?? []), ...(transformed.dynamicDeps ?? []), ...found.imports];
        // Vite's transformed output names imports it already resolved, valid only in this resolution window.
        const dependencies = await resolveAll(specifiers);
        // The module's own source specifiers stand in for them in later windows and processes, and only when
        // resolving them now reaches exactly the transformed module's edges: no plugin added, removed or
        // rewrote an import. Without that proof, a later window transforms the module again.
        const recordedAtNs = String(BigInt(Date.now()) * 1_000_000n);
        let source: string[] | null = null;
        const parsed = await profileSpan('graph.sourceEdges', () => sourceSpecifiers(absolute), 'concurrent');
        if (parsed && parsed.unresolved === unresolved) {
          const fromSource = await resolveAll(parsed.imports).catch(() => null);
          if (fromSource && sameEdges(fromSource, dependencies)) source = parsed.imports;
        }
        if (source === null) profileCount('graph.specifiers.unprovable');
        else if (options.persist) {
          await options.persist.packs.write(options.persist.environmentKey, absolute, {
            signature,
            recordedAtNs,
            specifiers: source,
            unresolved
          });
        }
        return { specifiers, unresolved, source, resolution: cache.resolution, dependencies };
      };
      const obtain = async (): Promise<ModuleSpecifiers> => {
        const [, , mtime = '0', ctime = '0'] = signature.split(':');
        const newest = BigInt(mtime) > BigInt(ctime) ? BigInt(mtime) : BigInt(ctime);
        const persist = options.persist;
        const persisted = persist
          ? await profileSpan(
              'graph.readSpecifiers',
              () => persist.packs.read(persist.environmentKey, absolute, signature, newest),
              'concurrent'
            )
          : null;
        if (!persisted) return await transform();
        return {
          specifiers: persisted.specifiers,
          unresolved: persisted.unresolved,
          source: persisted.specifiers,
          resolution: cache.resolution,
          dependencies: null
        };
      };
      const remember = (pending: Promise<ModuleSpecifiers>) => {
        specifierCache.set(edgeKey, pending);
        // A failure is reported in this window; a later window derives the specifiers again.
        pending.catch(() => {
          if (specifierCache.get(edgeKey) === pending) specifierCache.delete(edgeKey);
        });
        return pending;
      };
      edges = (async () => {
        let module = await (specifierCache.get(edgeKey) ?? remember(obtain()));
        if (module.source === null && module.resolution !== cache.resolution) {
          // Only resolved IDs are known for this module, from an earlier window: transform it again so Vite
          // resolves its imports against the files present now.
          profileCount('graph.retransforms');
          for (const mod of environment.moduleGraph.getModulesByFile?.(absolute) ?? [])
            environment.moduleGraph.invalidateModule?.(mod);
          module = await remember(transform());
        }
        const dependencies =
          module.resolution === cache.resolution && module.dependencies
            ? module.dependencies
            : await resolveAll(module.source ?? module.specifiers);
        const declaredGlobs: string[] = [];
        if (module.unresolved) {
          const globs = dynamicImportDeclarations[relative];
          if (!globs) {
            throw new Error(
              `unresolved dynamic import in ${relative}; declare its dependency domain in dynamicImports`
            );
          }
          declaredGlobs.push(...scopeDeclarations(globs));
        }
        return { dependencies, declaredGlobs };
      })();
      window.set(edgeKey, edges);
    }
    const result = await edges;
    for (const glob of result.declaredGlobs) declared.add(glob);
    return result.dependencies.filter((dependency): dependency is string => Boolean(dependency));
  };
  let frontier = pending;
  profileCount('graph.walks');
  while (frontier.length) {
    profileCount('graph.frontiers');
    frontier = (await Promise.all(frontier.map(visit))).flat();
  }
  profileCount('graph.modules', walked.size);
  return { files: [...files].sort(), externalPaths: [...externalPaths].sort(), declared: [...declared].sort() };
}
