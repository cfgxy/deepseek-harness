import type { ConnectorSupervisor } from '../supervisor.ts'
import type { ReadRequest } from '../types.ts'
import type { ArtifactStore } from './store.ts'
import type {
  ArtifactDataSourceCapability,
  ArtifactQueryRequest,
  ArtifactQueryResult,
} from './types.ts'

const SQL_WRITE_PATTERN = /\b(?:insert|update|delete|merge|alter|drop|create|grant|revoke|copy|call)\b|\binto\s+(?:outfile|dumpfile)\b/i

export interface InspectedSourceInfo {
  id: string
  revision: string
  kind: string
  label: string
  enabled: boolean
  policy: { maxBytes: number; maxRows: number }
}

export class ArtifactDataSourceBridge {
  private supervisor: ConnectorSupervisor

  constructor(
    supervisor: ConnectorSupervisor,
    private readonly store: ArtifactStore,
  ) {
    this.supervisor = supervisor
  }

  replaceSupervisor(supervisor: ConnectorSupervisor): void {
    this.supervisor = supervisor
  }

  private async getCapability(
    artifactId: string,
    versionNumber?: number,
  ): Promise<ArtifactDataSourceCapability> {
    const { version } = await this.store.getVersion(artifactId, versionNumber)
    const cap = version.capabilities?.datasource
    if (!cap) {
      throw new Error(`artifacts: artifact ${artifactId} (v${version.n}) does not have datasource capability granted`)
    }
    return cap
  }

  async listSources(
    artifactId: string,
    versionNumber?: number,
  ): Promise<readonly { id: string; revision: string; kind: string; label: string; enabled: boolean }[]> {
    const cap = await this.getCapability(artifactId, versionNumber)
    const allSources = this.supervisor.list()
    if (!cap.allowedSources || cap.allowedSources.length === 0) {
      return allSources
    }
    const allowed = new Set(cap.allowedSources)
    return allSources.filter(s => allowed.has(s.id))
  }

  async inspectSource(
    artifactId: string,
    sourceId: string,
    versionNumber?: number,
  ): Promise<InspectedSourceInfo> {
    const cap = await this.getCapability(artifactId, versionNumber)
    if (cap.allowedSources && cap.allowedSources.length > 0 && !cap.allowedSources.includes(sourceId)) {
      throw new Error(`artifacts: access to data source '${sourceId}' is denied for artifact ${artifactId}`)
    }
    return this.supervisor.inspect(sourceId)
  }

  async executeQuery(
    artifactId: string,
    versionNumber: number | undefined,
    request: ArtifactQueryRequest,
  ): Promise<ArtifactQueryResult> {
    const cap = await this.getCapability(artifactId, versionNumber)

    if (cap.allowedSources && cap.allowedSources.length > 0 && !cap.allowedSources.includes(request.sourceId)) {
      throw new Error(`artifacts: access to data source '${request.sourceId}' is denied for artifact ${artifactId}`)
    }

    // Access mode check
    const isRwAllowed = cap.accessMode === 'rw'
    if (!isRwAllowed && request.operation === 'sql.query') {
      const sql = typeof request.input.sql === 'string' ? request.input.sql : ''
      if (SQL_WRITE_PATTERN.test(sql)) {
        throw new Error('artifacts: write SQL operations are forbidden in read-only mode')
      }
    }

    const budgetMaxRows = Math.min(
      request.maxRows ?? Number.POSITIVE_INFINITY,
      cap.maxRows ?? Number.POSITIVE_INFINITY,
    )
    const budgetMaxBytes = Math.min(
      request.maxBytes ?? Number.POSITIVE_INFINITY,
      cap.maxBytes ?? Number.POSITIVE_INFINITY,
    )

    const supervisorRequest: ReadRequest = {
      apiVersion: 'v1',
      sourceId: request.sourceId,
      operation: request.operation,
      input: request.input,
      ...(Number.isFinite(budgetMaxRows) ? { maxRows: budgetMaxRows } : {}),
      ...(Number.isFinite(budgetMaxBytes) ? { maxBytes: budgetMaxBytes } : {}),
    }

    const result = await this.supervisor.execute(supervisorRequest)

    // Ensure completely sanitized response with zero credential or connection leakage
    return {
      source: {
        id: result.source.id,
        revision: result.source.revision,
      },
      data: result.data,
      truncated: result.truncated,
    }
  }
}
