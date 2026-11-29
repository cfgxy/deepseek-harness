import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ArtifactDataSourceBridge } from './datasource-bridge.ts'
import type { ArtifactStore } from './store.ts'
import type { ArtifactQueryRequest, PublishRequest, RollbackRequest } from './types.ts'

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

function toJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue
}

const jsonOutput = {
  schema: { type: 'json' as const },
  render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
}

export function registerArtifactTools(
  ctx: Context,
  store: ArtifactStore,
  bridge: ArtifactDataSourceBridge,
): () => void {
  const disposers: (() => void)[] = []

  disposers.push(ctx.tools.register(defineTool({
    name: 'enterprise_artifact_publish',
    description: 'Publish a new self-growing artifact / micro-app or update an existing one to an immutable snapshot version.',
    parameters: {
      id: { type: 'string', description: 'Artifact ID. Omit to create a new artifact.' },
      title: { type: 'string', description: 'Title of the artifact.' },
      description: { type: 'string', description: 'Description of the artifact purpose.' },
      label: { type: 'string', description: 'Version commit label (e.g., "Add monthly breakdown").' },
      page: { type: 'string', description: 'The main index.html content.' },
      files: { type: 'object', additionalProperties: true, description: 'Map of filename to content (or null to remove).' },
      base: { type: 'integer', description: 'Base version number expected before publishing (optimistic lock).' },
      ifMatch: { type: 'object', additionalProperties: true, description: 'Map of filename to expected sha256 checksum for conflict detection.' },
      capabilities: { type: 'object', additionalProperties: true, description: 'Granted capabilities: datasource, storage, sample.' },
    },
    output: jsonOutput,
    execute: async (args) => {
      const req = args as unknown as PublishRequest
      const artifact = await store.publish(req)
      return toJsonValue(artifact)
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'enterprise_artifact_get',
    description: 'Retrieve artifact metadata, full version timeline, and snapshot descriptors.',
    parameters: {
      id: { type: 'string', required: true, description: 'The 26-character artifact identifier.' },
    },
    output: jsonOutput,
    execute: async (args) => {
      const typed = args as { id: string }
      const artifact = await store.get(typed.id)
      return toJsonValue(artifact)
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'enterprise_artifact_read_file',
    description: 'Read the contents of a specific file from an immutable artifact version snapshot.',
    parameters: {
      id: { type: 'string', required: true, description: 'Artifact identifier.' },
      version: { type: 'integer', description: 'Version number. Defaults to latest version if omitted.' },
      path: { type: 'string', required: true, description: 'Relative path of the file (e.g. index.html).' },
    },
    output: {
      schema: { type: 'json' as const },
      render: (_args, value) => [{ type: 'text' as const, text: String((value as Record<string, unknown>).content ?? '') }],
    },
    execute: async (args) => {
      const typed = args as { id: string; version?: number; path: string }
      const { version } = await store.getVersion(typed.id, typed.version)
      const buf = await store.readFile(typed.id, version.n, typed.path)
      return toJsonValue({ content: buf.toString('utf8') })
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'enterprise_artifact_list',
    description: 'List all published self-growing artifacts sorted by last updated time.',
    parameters: {},
    output: jsonOutput,
    execute: async () => {
      const list = await store.list()
      return toJsonValue({ items: list })
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'enterprise_artifact_rollback',
    description: 'Roll back an artifact to any arbitrary historical version snapshot, creating a new immutable head.',
    parameters: {
      id: { type: 'string', required: true, description: 'Artifact identifier.' },
      targetVersion: { type: 'integer', required: true, description: 'The historical version number to restore.' },
      label: { type: 'string', description: 'Audit label for the rollback.' },
    },
    output: jsonOutput,
    execute: async (args) => {
      const typed = args as { id: string; targetVersion: number; label?: string }
      const req: RollbackRequest = {
        id: typed.id,
        targetVersion: typed.targetVersion,
        label: typed.label,
      }
      const artifact = await store.rollback(req)
      return toJsonValue(artifact)
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'enterprise_artifact_query_datasource',
    description: 'Safely execute a data source query on behalf of an artifact, enforcing credential shielding and policy boundaries.',
    parameters: {
      artifactId: { type: 'string', required: true, description: 'Artifact identifier requesting the data.' },
      version: { type: 'integer', description: 'Version number of the artifact. Defaults to latest.' },
      sourceId: { type: 'string', required: true, description: 'Data source identifier to query.' },
      operation: { type: 'string', required: true, enum: ['sql.query', 'catalog', 'directory.list', 'object.read'] },
      input: { type: 'object', required: true, additionalProperties: true, description: 'Operation parameters (e.g. { sql: "SELECT ..." }).' },
      maxRows: { type: 'integer', description: 'Max row limit override.' },
      maxBytes: { type: 'integer', description: 'Max byte limit override.' },
    },
    output: jsonOutput,
    execute: async (args) => {
      const typed = args as {
        artifactId: string
        version?: number
        sourceId: string
        operation: 'sql.query' | 'catalog' | 'directory.list' | 'object.read'
        input: Record<string, unknown>
        maxRows?: number
        maxBytes?: number
      }
      const queryReq: ArtifactQueryRequest = {
        sourceId: typed.sourceId,
        operation: typed.operation,
        input: typed.input ?? {},
        maxRows: typed.maxRows,
        maxBytes: typed.maxBytes,
      }
      const res = await bridge.executeQuery(typed.artifactId, typed.version, queryReq)
      return toJsonValue(res)
    },
  })))

  return () => {
    for (const dispose of disposers) dispose()
  }
}
