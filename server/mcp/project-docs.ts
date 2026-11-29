import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { MAX_BUNDLE_FILES } from '../../shared/mcp-limits.js';
import type { DocumentResponse } from '../../shared/api.js';
import type { BundleSnapshot } from '../../shared/mcp.js';
import { loadCatalog } from '../catalog.js';
import { DEFAULT_PORT, HOST } from '../config.js';
import type { RepositoryFiles } from '../files.js';
import { CONFIG_FILE, MAX_CONFIG_BYTES } from '../project-config.js';
import { catalogResponse, documentResponse } from '../responses.js';
import { WORK_DIRECTORY } from '../work.js';
import type { BundleFile } from './bundle.js';
import { configView } from './config-view.js';
import { openProjectFiles, PROJECT_ROOT, ProjectBoundaryChanged } from './project-files.js';

const REFERENCES = 'https://github.com/nessalabs/nessa-docs/blob/main/skills/nessa-docs/references';
export const PROJECT_EDIT_GUIDE = 'This MCP project is read-only. Call docs_location, make edits with your own file permissions, then call validate_docs.';
const READ_FAILED = 'The selected documentation could not be read. Check the folder and retry after the edit finishes.';

export class ProjectDocs {
  private readonly scope = randomUUID();
  private revision = 0;

  private constructor(
    private readonly project: Awaited<ReturnType<typeof openProjectFiles>>,
    private readonly reader: URL | null,
  ) {}

  static async open(root: string, rawPort?: string): Promise<ProjectDocs> {
    const value = rawPort?.trim() || String(DEFAULT_PORT);
    const port = Number(value);
    const reader = /^\d+$/.test(value) && port >= 1 && port <= 65535 ? new URL(`http://${HOST}:${port}`) : null;
    return new ProjectDocs(await openProjectFiles(root), reader);
  }

  async location() {
    const config = await this.configText().then((text) => ({ projectConfig: configView(text), configIssue: null }), (error: Error) => {
      if (error instanceof ProjectBoundaryChanged) throw error;
      return { projectConfig: null, configIssue: error.message };
    });
    const readerUrl = await this.runningReader();
    const { projectRoot, docsState } = this.project;
    return {
      projectRoot, docsState, readerUrl,
      readerUrlNote: readerUrl ? 'Loopback reader detected; it may be showing a different project. Verify the open project before relying on it.' : null,
      formatReference: `${REFERENCES}/format.md`,
      lifecycleReference: `${REFERENCES}/lifecycle.json`,
      configPath: posix.join(projectRoot, CONFIG_FILE),
      ...config,
      workRecords: {
        folder: posix.join(projectRoot, WORK_DIRECTORY),
        page: '<page>/<at>-<by>.md',
        task: '<page>/<task>/<at>-<by>.md',
        example: '2026-11-10T07-40-00Z-codex.md',
        rule: 'Add one new file per change. Never edit or delete an old record. Only people in work.people may accept or answer.',
      },
      instructions: PROJECT_EDIT_GUIDE,
    };
  }

  async configText(): Promise<string | null> {
    const path = `${PROJECT_ROOT}/${CONFIG_FILE}`;
    try {
      const { files } = this.project;
      if ((await files.inspect(path)).kind === 'missing') return null;
      const read = await files.readText(path, MAX_CONFIG_BYTES, posix.dirname(path));
      if (read.kind === 'text') return read.text;
    } catch (error) {
      if (error instanceof ProjectBoundaryChanged) throw error;
    }
    throw new Error(`${CONFIG_FILE} could not be read inside the selected project. Call validate_docs for Health.`);
  }

  async validate() {
    const { rootId, issues, documents } = catalogResponse(await this.catalog());
    return { ok: rootId !== null && issues.every((issue) => issue.severity !== 'error'), rootId, documents: documents.length, issues };
  }

  async read(): Promise<BundleSnapshot> {
    const revision = ++this.revision;
    const entries = new Map<string, BundleFile>();
    let bytes = 0;
    let exceeded = false;
    const owner = this.project.files;
    const overLimit = { kind: 'unreadable', reason: 'MCP explorer size limit reached' } as const;
    const files: RepositoryFiles = {
      ...owner,
      async readText(path, maxBytes, boundary) {
        if (exceeded) return overLimit;
        const outcome = await owner.readText(path, maxBytes, boundary);
        if (exceeded) return overLimit;
        if (outcome.kind === 'text' && !entries.has(path)) {
          bytes += Buffer.byteLength(outcome.text);
          if (entries.size >= MAX_BUNDLE_FILES || bytes > 256 * 1024 || outcome.text.length > 65536) {
            exceeded = true;
            return overLimit;
          }
          const relative = posix.relative(PROJECT_ROOT, path);
          entries.set(path, /\.md$/i.test(relative) ? { path: relative, markdown: outcome.text } : { path: relative, text: outcome.text });
        }
        return outcome;
      },
    };
    const catalog = await this.catalog(files);
    if (exceeded) throw new Error('The project exceeds the MCP explorer limits. Use the standalone reader or call validate_docs for Health.');
    if (!catalog.rootId) throw new Error('No system document was accepted. Call validate_docs for Health.');
    const observed = [...entries.values()].sort((a, b) => a.path.localeCompare(b.path));
    const documents = await Promise.all([...catalog.documents.keys()].map((id) => documentResponse(catalog, id, owner))).catch((error: unknown) => {
      throw error instanceof ProjectBoundaryChanged ? error : new Error(READ_FAILED);
    });
    return {
      files: observed, scope: this.scope, revision, storage: { kind: 'project' },
      catalog: catalogResponse(catalog),
      documents: documents.filter((doc): doc is DocumentResponse => !('error' in doc)),
    };
  }

  private async catalog(files = this.project.files) {
    try { return await loadCatalog(files, PROJECT_ROOT); }
    catch (error) { throw error instanceof ProjectBoundaryChanged ? error : new Error(READ_FAILED); }
  }

  private async runningReader(): Promise<string | null> {
    if (!this.reader) return null;
    try {
      const response = await fetch(new URL('/api/health', this.reader), { redirect: 'error', signal: AbortSignal.timeout(500) });
      if (!response.ok) return null;
      const body = await response.json() as { ok?: unknown; client?: unknown } | null;
      return body?.ok === true && typeof body.client === 'string' && body.client.startsWith('/assets/') ? this.reader.origin : null;
    } catch { return null; }
  }
}
