export interface ArtifactDataSourceCapability {
  allowedSources?: string[] | undefined
  accessMode?: 'ro' | 'rw' | undefined
  maxRows?: number | undefined
  maxBytes?: number | undefined
}

export interface ArtifactCapabilities {
  datasource?: ArtifactDataSourceCapability | undefined
  storage?: boolean | undefined
  sample?: boolean | undefined
}

export interface ArtifactVersion {
  n: number
  at: string
  label?: string | undefined
  agent?: string | undefined
  cwd?: string | undefined
  files: string[]
  size: number
  checksums: Record<string, string>
  capabilities?: ArtifactCapabilities | undefined
  dataSources?: string[] | undefined
}

export interface Artifact {
  id: string
  title: string
  description?: string | undefined
  created: string
  updated: string
  versions: ArtifactVersion[]
}

export interface PublishRequest {
  id?: string | undefined
  title?: string | undefined
  description?: string | undefined
  label?: string | undefined
  base?: number | undefined
  page?: string | undefined
  files?: Record<string, string | Uint8Array | null> | undefined
  ifMatch?: Record<string, string | null> | undefined
  capabilities?: ArtifactCapabilities | undefined
  agent?: string | undefined
  cwd?: string | undefined
}

export interface RollbackRequest {
  id: string
  targetVersion: number
  label?: string | undefined
  agent?: string | undefined
}

export interface ConflictPath {
  path: string
  expected?: string | null | undefined
  actual?: string | null | undefined
}

export class ArtifactConflictError extends Error {
  constructor(
    message: string,
    public readonly newest: number,
    public readonly paths: ConflictPath[],
  ) {
    super(message)
    this.name = 'ArtifactConflictError'
  }
}

export interface ArtifactQueryRequest {
  sourceId: string
  operation: 'sql.query' | 'catalog' | 'directory.list' | 'object.read'
  input: Record<string, unknown>
  maxRows?: number | undefined
  maxBytes?: number | undefined
}

export interface ArtifactQueryResult {
  source: { id: string; revision: string }
  data: unknown
  truncated: boolean
}
