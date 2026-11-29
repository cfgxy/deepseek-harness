import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context, Fiber, Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import { createMcpToolDefinition } from '@deepseek-ai/dsh-mcp-client'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { credentialRef, isCredentialRefName } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-tools'
import { LocalDirectoryConnector } from './local-directory.ts'
import { S3Connector } from './s3.ts'
import { SftpConnector } from './sftp.ts'
import { FtpConnector } from './ftp.ts'
import { WebDavConnector } from './webdav.ts'
import { MountedDirectoryConnector } from './mounted-directory.ts'
import { MysqlConnector } from './mysql.ts'
import { PostgreSqlConnector } from './postgresql.ts'
import { ConnectorSupervisor } from './supervisor.ts'
import { DataSourcesBroker, type BrokerBootstrap, type BrokerRequest } from './broker.ts'
import type {
  DataSourcesCredentialListResult,
  DataSourcesCredentialMutationResult,
  DataSourcesCredentialSummary,
  DataSourcesEnvStatus,
  DataSourcesInstallResult,
  DataSourcesProbeResult,
} from './api.ts'
import { checkEnvironment, installEnvironment, resolveUvPath } from './env-installer.ts'
import type { ReadRequest, SourceConfig } from './types.ts'
import {
  ArtifactDataSourceBridge,
  ArtifactStore,
  registerArtifactTools,
} from './artifacts/index.ts'

export * from './artifacts/index.ts'

export const name = 'data-sources'
export const inject = ['tools', 'credentials']

export interface Config {
  sources: Volatile<SourceConfig[]>
  pythonCommand?: string
}

const Policy = z.object({
  maxBytes: z.number().step(1).min(1).required(),
  maxRows: z.number().step(1).min(1).required(),
  allowedPath: z.string(),
  allowedPrefix: z.string(),
})

export const Config = z.object({
  pythonCommand: z.string().default('uv'),
  sources: z.array(z.object({
    id: z.string().required(),
    revision: z.string().required(),
    kind: z.union(['local-directory', 's3', 'sftp', 'smb', 'nfs', 'ftp', 'webdav', 'mysql', 'postgresql'] as const).required(),
    label: z.string().required(),
    enabled: z.boolean().default(true),
    credentialRef: z.string(),
    connection: z.object({
      endpoint: z.string(), bucket: z.string(), region: z.string(), host: z.string(), port: z.number().step(1).min(1).max(65535),
      database: z.string(), knownHostsPath: z.string(), timeoutMs: z.number().step(1).min(1), statementTimeoutMs: z.number().step(1).min(1),
      tls: z.object({ enabled: z.boolean(), caPath: z.string(), serverName: z.string() }),
    }).default({}),
    policy: Policy.required(),
  })).default([]).volatile(),
})

const requestSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['sourceId', 'operation', 'input'],
  properties: {
    sourceId: { type: 'string' },
    operation: { type: 'string', enum: ['catalog', 'object.read', 'directory.list', 'sql.query'] },
    input: { type: 'object', additionalProperties: true },
    maxBytes: { type: 'integer', minimum: 1 },
    maxRows: { type: 'integer', minimum: 1 },
  },
} as const

function pythonEnvironment(bootstrap: BrokerBootstrap): Record<string, string> {
  const address = bootstrap.endpoint.transport === 'unix' ? bootstrap.endpoint.path : `tcp://${bootstrap.endpoint.host}:${bootstrap.endpoint.port}`
  return { DSH_DATA_SOURCES_BROKER: address, DSH_DATA_SOURCES_BROKER_CAPABILITY: bootstrap.capability }
}

async function admitBrokerOperation(supervisor: ConnectorSupervisor, request: BrokerRequest): Promise<unknown> {
  if (request.operation === 'database.acquire') {
    const intent = request.arguments.intent
    if (intent !== 'list' && intent !== 'describe' && intent !== 'query') throw new Error('data-sources: database intent is invalid')
    const sourceIds = request.arguments.source_ids
    if (!Array.isArray(sourceIds) || !sourceIds.every(id => typeof id === 'string')) {
      throw new Error('data-sources: database scope is required')
    }
    return supervisor.acquireDatabaseScope(
      sourceIds, positiveInteger(request.arguments.max_rows), positiveInteger(request.arguments.max_bytes),
    )
  }
  const sourceId = request.arguments.source_id
  if (request.operation === 'source_list') return supervisor.list()
  if (typeof sourceId !== 'string') throw new Error('data-sources: broker source_id is required')
  if (request.operation === 'source_info') return supervisor.inspect(sourceId)
  if (request.operation === 'source_probe') return await supervisor.probe(sourceId)
  if (request.operation === 'file.list') return await supervisor.listFiles(sourceId)
  if (request.operation === 'file.search') {
    const query = request.arguments.query
    if (typeof query !== 'string') throw new Error('data-sources: file search query is required')
    return await supervisor.listFiles(sourceId, query)
  }
  if (request.operation === 'file.read') {
    const objectId = request.arguments.object_id
    if (typeof objectId !== 'string') throw new Error('data-sources: file object id is required')
    return await supervisor.readFile(sourceId, objectId, positiveInteger(request.arguments.max_bytes))
  }
  // The remaining vocabulary is deliberately deny-by-default until its object-ID,
  // query-scope and DuckDB attachment admission is implemented in the Host.
  throw new Error('data-sources: broker operation is not admitted')
}
function positiveInteger(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error('data-sources: budget is invalid')
  return value
}


function mcpText(value: unknown): { content: { type: 'text'; text: string }[] } {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] }
}

declare module '@deepseek-ai/cordis' {
  interface Context { dataSources: DataSourcesRemote }
}

export interface DataSourcesEnvDelegate {
  checkEnvironment: (signal: AbortSignal) => Promise<DataSourcesEnvStatus>
  installEnvironment: (signal: AbortSignal) => Promise<DataSourcesInstallResult>
  reloadMcp: (signal: AbortSignal) => Promise<DataSourcesInstallResult>
}

/** Browser-safe remote surface: probes disclose no credentials, paths, or provider errors. */
export class DataSourcesRemote extends TypertRemoteService {
  constructor(
    ctx: Context,
    private supervisor: ConnectorSupervisor,
    private envDelegate?: DataSourcesEnvDelegate,
  ) {
    super(ctx, 'dataSources')
  }

  /** Replace the current configuration snapshot after a live Loader update. */
  replaceSupervisor(supervisor: ConnectorSupervisor): void { this.supervisor = supervisor }

  @Remote
  async probe(request: { sourceId: string }, signal: AbortSignal): Promise<DataSourcesProbeResult> {
    signal.throwIfAborted()
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(request.sourceId)) return { ok: false, message: 'Invalid source identifier.' }
    try {
      const result = await this.supervisor.probe(request.sourceId)
      signal.throwIfAborted()
      return { ok: true, source: result.source, connector: result.connector, observedAt: result.observedAt }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : 'Connection test failed.' }
    }
  }

  @Remote
  async checkEnvironment(signal: AbortSignal): Promise<DataSourcesEnvStatus> {
    signal.throwIfAborted()
    if (!this.envDelegate) return { hasPython: false, hasUv: false, mcpRunning: false }
    return await this.envDelegate.checkEnvironment(signal)
  }

  @Remote
  async installEnvironment(signal: AbortSignal): Promise<DataSourcesInstallResult> {
    signal.throwIfAborted()
    if (!this.envDelegate) return { ok: false, message: '环境管理服务未就绪' }
    return await this.envDelegate.installEnvironment(signal)
  }

  @Remote
  async reloadMcp(signal: AbortSignal): Promise<DataSourcesInstallResult> {
    signal.throwIfAborted()
    if (!this.envDelegate) return { ok: false, message: '环境管理服务未就绪' }
    return await this.envDelegate.reloadMcp(signal)
  }

  @Remote
  async listCredentials(signal: AbortSignal): Promise<DataSourcesCredentialListResult> {
    signal.throwIfAborted()
    const credentials = this.ctx.get('credentials')
    const refNames = new Set<string>()
    try {
      const dshHome = process.env.DSH_HOME || (process.platform === 'win32'
        ? join(process.env.USERPROFILE || 'C:\\Users\\Default', '.dsh')
        : join(process.env.HOME || '/root', '.dsh'))
      const filename = join(dshHome, '.credentials.yaml')
      const text = await readFile(filename, 'utf8')
      let inRefs = false
      for (const line of text.split('\n')) {
        const trimmed = line.trim()
        if (/^refs:\s*$/.test(trimmed)) {
          inRefs = true
          continue
        }
        if (inRefs) {
          if (/^[a-zA-Z0-9_-]+:\s*$/.test(trimmed) && !line.startsWith(' ') && !line.startsWith('\t')) {
            inRefs = false
            continue
          }
          const match = /^\s+([A-Za-z_][A-Za-z0-9_]*):/.exec(line)
          if (match && match[1]) {
            refNames.add(match[1])
          }
        }
      }
    } catch {
      // file missing or unreadable
    }

    for (const ref of this.supervisor.credentialRefs()) {
      refNames.add(ref)
    }

    const summaries: DataSourcesCredentialSummary[] = []
    for (const ref of refNames) {
      if (credentials) {
        try {
          const info = await credentials.describe(credentialRef(ref))
          summaries.push({
            ref,
            configured: info.configured,
            source: info.source,
            writable: info.writable,
          })
          continue
        } catch {}
      }
      summaries.push({ ref, configured: true, writable: true })
    }
    return { ok: true, credentials: summaries }
  }

  @Remote
  async saveCredential(
    request: { ref: string; value: string },
    signal: AbortSignal,
  ): Promise<DataSourcesCredentialMutationResult> {
    signal.throwIfAborted()
    const ref = request.ref.trim()
    if (!isCredentialRefName(ref)) {
      return { ok: false, message: '凭据引用名称必须由英文字母、数字或下划线组成（且不能以数字开头）' }
    }
    if (!request.value || request.value.trim() === '') {
      return { ok: false, message: '凭据值不能为空' }
    }
    const credentials = this.ctx.get('credentials')
    if (!credentials) return { ok: false, message: '宿主机凭据服务未就绪' }
    try {
      await credentials.set(credentialRef(ref), request.value)
      return { ok: true }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
  }

  @Remote
  async deleteCredential(
    request: { ref: string },
    signal: AbortSignal,
  ): Promise<DataSourcesCredentialMutationResult> {
    signal.throwIfAborted()
    const ref = request.ref.trim()
    if (!isCredentialRefName(ref)) {
      return { ok: false, message: '无效的凭据引用名称' }
    }
    const credentials = this.ctx.get('credentials')
    if (!credentials) return { ok: false, message: '宿主机凭据服务未就绪' }
    try {
      await credentials.unset(credentialRef(ref))
      return { ok: true }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
  }
}

/** Register native read tools through the MCP result adapter so every result has one canonical projection. */
function applyDataSourceTools(ctx: Context, getSupervisor: () => ConnectorSupervisor): void {
  ctx.effect(() => ctx.tools.register(createMcpToolDefinition(ctx, {
    name: 'data_sources_list', rawName: 'data_sources_list', description: 'List configured read-only data sources without credentials.',
    inputSchema: { type: 'object', additionalProperties: false },
    call: async () => mcpText(getSupervisor().list()),
  })))
  ctx.effect(() => ctx.tools.register(createMcpToolDefinition(ctx, {
    name: 'data_sources_inspect', rawName: 'data_sources_inspect', description: 'Inspect a configured source policy without credentials.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['sourceId'], properties: { sourceId: { type: 'string' } } },
    call: async args => mcpText(getSupervisor().inspect(String(args.sourceId))),
  })))
  ctx.effect(() => ctx.tools.register(createMcpToolDefinition(ctx, {
    name: 'data_sources_probe', rawName: 'data_sources_probe', description: 'Test an enabled source without returning credentials or source contents.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['sourceId'], properties: { sourceId: { type: 'string' } } },
    call: async args => mcpText(await getSupervisor().probe(String(args.sourceId))),
  })))
  ctx.effect(() => ctx.tools.register(createMcpToolDefinition(ctx, {
    name: 'data_sources_read', rawName: 'data_sources_read', description: 'Perform a policy-limited read from a configured data source.',
    inputSchema: requestSchema,
    call: async args => mcpText(await getSupervisor().execute({ apiVersion: 'v1', ...args } as ReadRequest)),
  })))
}

/** Install native compatibility tools and a lifecycle-owned, capability-gated Python MCP child. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const createSupervisor = () => new ConnectorSupervisor(config.sources.get(), [
    new LocalDirectoryConnector(), new S3Connector(), new SftpConnector(), new MountedDirectoryConnector('smb'), new MountedDirectoryConnector('nfs'), new FtpConnector(), new WebDavConnector(), new MysqlConnector(), new PostgreSqlConnector(),
  ], ctx.credentials)
  let supervisor = createSupervisor()
  const cwd = fileURLToPath(new URL('../python', import.meta.url))
  const broker = new DataSourcesBroker((request, signal) => {
    signal.throwIfAborted()
    return admitBrokerOperation(supervisor, request)
  })
  const bootstrap = await broker.start()
  let child: Fiber | undefined
  let mcpRunning = false

  async function restartMcp(explicitUv?: string): Promise<boolean> {
    if (ctx.fiber.uid === null) return false
    if (child) {
      try { await child.dispose() } catch {}
      child = undefined
    }
    if (ctx.fiber.uid === null) return false
    const uvCommand = explicitUv ?? (await resolveUvPath(cwd, config.pythonCommand)) ?? config.pythonCommand ?? 'uv'
    if (ctx.fiber.uid === null) return false
    child = ctx.plugin(McpClient, McpClient.Config({
      transport: 'stdio', serverName: 'data-sources-python', command: uvCommand,
      args: ['run', '--frozen', 'dsh-data-sources-mcp'], cwd, env: pythonEnvironment(bootstrap),
      failOnStartupError: false, reconnect: { enabled: false },
    }))
    try {
      await child.await()
      mcpRunning = true
      return true
    } catch (error) {
      mcpRunning = false
      ctx.logger.warn('data-sources: optional python MCP bridge is unavailable (%s); native data source tools remain active', error instanceof Error ? error.message : String(error))
      return false
    }
  }

  const envDelegate: DataSourcesEnvDelegate = {
    checkEnvironment: async () => {
      const status = await checkEnvironment(cwd, config.pythonCommand)
      return { ...status, mcpRunning: mcpRunning || status.mcpRunning }
    },
    installEnvironment: async (signal) => {
      const res = await installEnvironment(cwd, signal)
      if (res.ok) {
        const uvPath = await resolveUvPath(cwd)
        const started = await restartMcp(uvPath)
        return {
          ok: true,
          message: started
            ? 'Python / uv 环境与 MCP 依赖已成功安装并启动！'
            : '依赖已安装完成，建议重新加载以启动 MCP 服务。',
        }
      }
      return res
    },
    reloadMcp: async () => {
      const started = await restartMcp()
      return {
        ok: started,
        message: started ? 'MCP 服务已重新加载并正常运行。' : 'MCP 服务启动失败，请检查环境或重试一键安装。',
      }
    },
  }

  const remote = new DataSourcesRemote(ctx, supervisor, envDelegate)
  const dshHome = process.env.DSH_HOME || (process.platform === 'win32'
    ? join(process.env.USERPROFILE || 'C:\\Users\\Default', '.dsh')
    : join(process.env.HOME || '/root', '.dsh'))
  const artifactsDir = process.env.DSH_ARTIFACTS_DIR || join(dshHome, 'artifacts')
  const artifactStore = new ArtifactStore(artifactsDir)
  const artifactBridge = new ArtifactDataSourceBridge(supervisor, artifactStore)

  const onVolatileUpdate = ctx.on.bind(ctx) as unknown as (event: 'loader/volatile-update', listener: () => void) => void
  onVolatileUpdate('loader/volatile-update', () => {
    try {
      supervisor = createSupervisor()
      remote.replaceSupervisor(supervisor)
      artifactBridge.replaceSupervisor(supervisor)
    } catch (error) { ctx.logger.warn('data-sources: rejected live source configuration update: %o', error) }
  })
  applyDataSourceTools(ctx, () => supervisor)
  registerArtifactTools(ctx, () => artifactStore, () => artifactBridge)

  ctx.effect(function* () {
    child = ctx.plugin(McpClient, McpClient.Config({
      transport: 'stdio', serverName: 'data-sources-python', command: config.pythonCommand ?? 'uv',
      args: ['run', '--frozen', 'dsh-data-sources-mcp'], cwd, env: pythonEnvironment(bootstrap),
      failOnStartupError: false, reconnect: { enabled: false },
    }))
    yield async () => {
      if (child) await child.dispose()
      await broker.dispose()
    }
  }, 'data-sources.python-mcp')
  try {
    await child?.await()
    mcpRunning = true
  } catch (error) {
    mcpRunning = false
    ctx.logger.warn('data-sources: optional python MCP bridge is unavailable (%s); native data source tools remain active', error instanceof Error ? error.message : String(error))
  }
}
