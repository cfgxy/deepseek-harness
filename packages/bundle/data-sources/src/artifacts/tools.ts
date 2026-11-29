import type { Context } from '@deepseek-ai/cordis'
import { createMcpToolDefinition } from '@deepseek-ai/dsh-mcp-client'
import type { ArtifactDataSourceBridge } from './datasource-bridge.ts'
import type { ArtifactStore } from './store.ts'
import type { ArtifactQueryRequest, PublishRequest, RollbackRequest } from './types.ts'

function mcpText(value: unknown): { content: { type: 'text'; text: string }[] } {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] }
}

export function registerArtifactTools(
  ctx: Context,
  getStore: () => ArtifactStore,
  getBridge: () => ArtifactDataSourceBridge,
): void {
  ctx.effect(() => ctx.tools.register(createMcpToolDefinition(ctx, {
    name: 'artifact_publish',
    rawName: 'artifact_publish',
    description: 'Publish a new self-growing artifact / micro-app or update an existing one to an immutable snapshot version.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Artifact ID. Omit to create a new artifact.' },
        title: { type: 'string', description: 'Title of the artifact.' },
        description: { type: 'string', description: 'Description of the artifact purpose.' },
        label: { type: 'string', description: 'Version commit label (e.g., "Add monthly breakdown").' },
        page: { type: 'string', description: 'The main index.html content.' },
        files: { type: 'object', description: 'Map of filename to content (or null to remove).' },
        base: { type: 'integer', description: 'Base version number expected before publishing (optimistic lock).' },
        ifMatch: { type: 'object', description: 'Map of filename to expected sha256 checksum for conflict detection.' },
        capabilities: {
          type: 'object',
          description: 'Granted capabilities: datasource, storage, sample.',
          properties: {
            datasource: {
              type: 'object',
              properties: {
                allowedSources: { type: 'array', items: { type: 'string' } },
                accessMode: { type: 'string', enum: ['ro', 'rw'] },
                maxRows: { type: 'integer' },
                maxBytes: { type: 'integer' },
              },
            },
            storage: { type: 'boolean' },
            sample: { type: 'boolean' },
          },
        },
      },
    },
    call: async (args) => {
      const store = getStore()
      const req = args as unknown as PublishRequest
      const artifact = await store.publish(req)
      return mcpText(artifact)
    },
  })))

  ctx.effect(() => ctx.tools.register(createMcpToolDefinition(ctx, {
    name: 'artifact_get',
    rawName: 'artifact_get',
    description: 'Retrieve artifact metadata, full version timeline, and snapshot descriptors.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'The 26-character artifact identifier.' },
      },
    },
    call: async (args) => {
      const store = getStore()
      const id = typeof args.id === 'string' ? args.id : String(args.id)
      const artifact = await store.get(id)
      return mcpText(artifact)
    },
  })))

  ctx.effect(() => ctx.tools.register(createMcpToolDefinition(ctx, {
    name: 'artifact_read_file',
    rawName: 'artifact_read_file',
    description: 'Read the contents of a specific file from an immutable artifact version snapshot.',
    inputSchema: {
      type: 'object',
      required: ['id', 'path'],
      properties: {
        id: { type: 'string', description: 'Artifact identifier.' },
        version: { type: 'integer', description: 'Version number. Defaults to latest version if omitted.' },
        path: { type: 'string', description: 'Relative path of the file (e.g. index.html).' },
      },
    },
    call: async (args) => {
      const store = getStore()
      const id = typeof args.id === 'string' ? args.id : String(args.id)
      const path = typeof args.path === 'string' ? args.path : String(args.path)
      const versionNum = args.version !== undefined ? Number(args.version) : undefined
      const { version } = await store.getVersion(id, versionNum)
      const buf = await store.readFile(id, version.n, path)
      return {
        content: [{
          type: 'text',
          text: buf.toString('utf8'),
        }],
      }
    },
  })))

  ctx.effect(() => ctx.tools.register(createMcpToolDefinition(ctx, {
    name: 'artifact_list',
    rawName: 'artifact_list',
    description: 'List all published self-growing artifacts sorted by last updated time.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    call: async () => {
      const store = getStore()
      const list = await store.list()
      return mcpText(list)
    },
  })))

  ctx.effect(() => ctx.tools.register(createMcpToolDefinition(ctx, {
    name: 'artifact_rollback',
    rawName: 'artifact_rollback',
    description: 'Roll back an artifact to any arbitrary historical version snapshot, creating a new immutable head.',
    inputSchema: {
      type: 'object',
      required: ['id', 'targetVersion'],
      properties: {
        id: { type: 'string', description: 'Artifact identifier.' },
        targetVersion: { type: 'integer', description: 'The historical version number to restore.' },
        label: { type: 'string', description: 'Audit label for the rollback.' },
      },
    },
    call: async (args) => {
      const store = getStore()
      const req: RollbackRequest = {
        id: typeof args.id === 'string' ? args.id : String(args.id),
        targetVersion: Number(args.targetVersion),
        label: typeof args.label === 'string' ? args.label : undefined,
      }
      const artifact = await store.rollback(req)
      return mcpText(artifact)
    },
  })))

  ctx.effect(() => ctx.tools.register(createMcpToolDefinition(ctx, {
    name: 'artifact_query_datasource',
    rawName: 'artifact_query_datasource',
    description: 'Safely execute a data source query on behalf of an artifact, enforcing credential shielding and policy boundaries.',
    inputSchema: {
      type: 'object',
      required: ['artifactId', 'sourceId', 'operation', 'input'],
      properties: {
        artifactId: { type: 'string', description: 'Artifact identifier requesting the data.' },
        version: { type: 'integer', description: 'Version number of the artifact. Defaults to latest.' },
        sourceId: { type: 'string', description: 'Data source identifier to query.' },
        operation: { type: 'string', enum: ['sql.query', 'catalog', 'directory.list', 'object.read'] },
        input: { type: 'object', description: 'Operation parameters (e.g. { sql: "SELECT ..." }).' },
        maxRows: { type: 'integer', description: 'Max row limit override.' },
        maxBytes: { type: 'integer', description: 'Max byte limit override.' },
      },
    },
    call: async (args) => {
      const bridge = getBridge()
      const artifactId = typeof args.artifactId === 'string' ? args.artifactId : String(args.artifactId)
      const versionNum = args.version !== undefined ? Number(args.version) : undefined
      const queryReq: ArtifactQueryRequest = {
        sourceId: typeof args.sourceId === 'string' ? args.sourceId : String(args.sourceId),
        operation: args.operation as ArtifactQueryRequest['operation'],
        input: typeof args.input === 'object' && args.input !== null ? (args.input as Record<string, unknown>) : {},
        maxRows: args.maxRows !== undefined ? Number(args.maxRows) : undefined,
        maxBytes: args.maxBytes !== undefined ? Number(args.maxBytes) : undefined,
      }
      const res = await bridge.executeQuery(artifactId, versionNum, queryReq)
      return mcpText(res)
    },
  })))
}
