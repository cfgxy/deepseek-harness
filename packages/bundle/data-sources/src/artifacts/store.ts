import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, normalize } from 'node:path'
import {
  ArtifactConflictError,
  type Artifact,
  type ArtifactVersion,
  type ConflictPath,
  type PublishRequest,
  type RollbackRequest,
} from './types.ts'

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'

let lastStamp = 0
export function nextStamp(): string {
  let now = Date.now()
  if (now <= lastStamp) {
    now = lastStamp + 1
  }
  lastStamp = now
  return new Date(now).toISOString()
}

export function newId(): string {
  const bytes = randomBytes(16)
  let bits = 0
  let value = 0
  let output = ''
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i]
    if (byte === undefined) continue
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      output += BASE32_ALPHABET.charAt((value >>> (bits - 5)) & 31)
      bits -= 5
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET.charAt((value << (5 - bits)) & 31)
  }
  return output.slice(0, 26)
}

export function isValidId(id: string): boolean {
  return /^[a-z2-7]{26}$/.test(id)
}

export function cleanPath(filePath: string): string {
  if (!filePath || typeof filePath !== 'string') {
    throw new Error('artifacts: file path must be a non-empty string')
  }
  if (filePath.includes('\0')) {
    throw new Error('artifacts: file path contains null byte')
  }
  const normalized = normalize(filePath.replace(/\\/g, '/')).replace(/^\/+/, '')
  const parts = normalized.split('/')
  if (parts.some(p => p === '..' || p === '.' || p === '')) {
    throw new Error(`artifacts: path traversal rejected: ${filePath}`)
  }
  return normalized
}

async function writeAtomic(filePath: string, data: string | Uint8Array): Promise<void> {
  const dir = dirname(filePath)
  await mkdir(dir, { recursive: true })
  const tmpPath = `${filePath}.${randomUUID()}.tmp`
  await writeFile(tmpPath, data)
  await rename(tmpPath, filePath)
}

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

export class ArtifactStore {
  constructor(public readonly dir: string) {}

  private artifactDir(id: string): string {
    if (!isValidId(id)) {
      throw new Error(`artifacts: invalid artifact identifier: ${id}`)
    }
    return join(this.dir, id)
  }

  private metaPath(id: string): string {
    return join(this.artifactDir(id), 'meta.json')
  }

  private versionDir(id: string, n: number): string {
    return join(this.artifactDir(id), `v${n}`)
  }

  async list(): Promise<Artifact[]> {
    try {
      await mkdir(this.dir, { recursive: true })
      const entries = await readdir(this.dir, { withFileTypes: true })
      const artifacts: Artifact[] = []
      for (const entry of entries) {
        if (!entry.isDirectory() || !isValidId(entry.name)) continue
        try {
          const content = await readFile(this.metaPath(entry.name), 'utf8')
          artifacts.push(JSON.parse(content) as Artifact)
        } catch {
          // ignore incomplete or unreadable artifact folders
        }
      }
      return artifacts.sort((a, b) => new Date(b.updated).getTime() - new Date(a.updated).getTime())
    } catch {
      return []
    }
  }

  async get(id: string): Promise<Artifact> {
    const metaFile = this.metaPath(id)
    try {
      const content = await readFile(metaFile, 'utf8')
      return JSON.parse(content) as Artifact
    } catch (_error) {
      throw new Error(`artifacts: artifact not found: ${id}`)
    }
  }

  async getVersion(id: string, versionNumber?: number): Promise<{ artifact: Artifact; version: ArtifactVersion }> {
    const artifact = await this.get(id)
    if (artifact.versions.length === 0) {
      throw new Error(`artifacts: artifact ${id} has no versions`)
    }
    const version = versionNumber === undefined
      ? artifact.versions[artifact.versions.length - 1]
      : artifact.versions.find(v => v.n === versionNumber)
    if (!version) {
      throw new Error(`artifacts: artifact ${id} version ${versionNumber ?? 'latest'} not found`)
    }
    return { artifact, version }
  }

  async readFile(id: string, versionNumber: number, filePath: string): Promise<Buffer> {
    const cleaned = cleanPath(filePath)
    const fileOnDisk = join(this.versionDir(id, versionNumber), cleaned)
    try {
      return await readFile(fileOnDisk)
    } catch {
      throw new Error(`artifacts: file ${filePath} not found in artifact ${id} v${versionNumber}`)
    }
  }

  async publish(request: PublishRequest): Promise<Artifact> {
    const now = nextStamp()
    await mkdir(this.dir, { recursive: true })

    if (!request.id) {
      // Creating a new artifact
      if (!request.page && (!request.files || Object.keys(request.files).length === 0)) {
        throw new Error('artifacts: a new artifact requires a page (index.html) or at least one file')
      }
      const id = newId()
      const v1Dir = this.versionDir(id, 1)
      await mkdir(v1Dir, { recursive: true })

      const checksums: Record<string, string> = {}
      const fileList: string[] = []
      let totalSize = 0

      // Write page as index.html
      if (request.page !== undefined) {
        const pageBuffer = Buffer.from(request.page, 'utf8')
        await writeFile(join(v1Dir, 'index.html'), pageBuffer)
        checksums['index.html'] = sha256(pageBuffer)
        fileList.push('index.html')
        totalSize += pageBuffer.byteLength
      }

      // Write additional files
      if (request.files) {
        for (const [name, content] of Object.entries(request.files)) {
          if (content === null) continue
          const cleanName = cleanPath(name)
          if (cleanName === 'index.html' && request.page !== undefined) continue
          const buffer = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content)
          const targetPath = join(v1Dir, cleanName)
          await mkdir(dirname(targetPath), { recursive: true })
          await writeFile(targetPath, buffer)
          checksums[cleanName] = sha256(buffer)
          fileList.push(cleanName)
          totalSize += buffer.byteLength
        }
      }

      const initialVersion: ArtifactVersion = {
        n: 1,
        at: now,
        label: request.label ?? 'Initial version',
        agent: request.agent,
        cwd: request.cwd,
        files: fileList.sort(),
        size: totalSize,
        checksums,
        capabilities: request.capabilities,
      }

      const artifact: Artifact = {
        id,
        title: request.title?.trim() || 'Untitled Artifact',
        description: request.description?.trim(),
        created: now,
        updated: now,
        versions: [initialVersion],
      }

      await writeAtomic(this.metaPath(id), JSON.stringify(artifact, null, 2))
      return artifact
    }

    // Updating existing artifact
    const artifact = await this.get(request.id)
    const latest = artifact.versions[artifact.versions.length - 1]
    if (!latest) {
      throw new Error(`artifacts: artifact ${request.id} has no valid version`)
    }

    // Concurrency checks
    if (request.base !== undefined && request.base !== latest.n) {
      throw new ArtifactConflictError(
        `Artifact ${request.id} version conflict: base is ${request.base}, but newest is ${latest.n}`,
        latest.n,
        [],
      )
    }

    if (request.ifMatch) {
      const conflicts: ConflictPath[] = []
      for (const [filePath, expected] of Object.entries(request.ifMatch)) {
        const cleanName = cleanPath(filePath)
        const actual = latest.checksums[cleanName] ?? null
        if (expected !== actual) {
          conflicts.push({ path: cleanName, expected, actual })
        }
      }
      if (conflicts.length > 0) {
        throw new ArtifactConflictError(
          `Artifact ${request.id} file checksum conflict against version ${latest.n}`,
          latest.n,
          conflicts,
        )
      }
    }

    const nextN = latest.n + 1
    const nextDir = this.versionDir(artifact.id, nextN)
    const prevDir = this.versionDir(artifact.id, latest.n)
    await mkdir(nextDir, { recursive: true })

    const filesToKeep = new Map<string, { buffer?: Buffer; copyFromPrev?: boolean }>()

    // Carry forward existing files from latest version unless modified or deleted
    for (const fileName of latest.files) {
      const isOverwritten = request.files && Object.prototype.hasOwnProperty.call(request.files, fileName)
      const isPageOverwritten = fileName === 'index.html' && request.page !== undefined
      if (!isOverwritten && !isPageOverwritten) {
        filesToKeep.set(fileName, { copyFromPrev: true })
      }
    }

    // Apply file deletions or updates
    if (request.files) {
      for (const [name, content] of Object.entries(request.files)) {
        const cleanName = cleanPath(name)
        if (content === null) {
          filesToKeep.delete(cleanName)
        } else {
          const buffer = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content)
          filesToKeep.set(cleanName, { buffer })
        }
      }
    }

    // Apply page update
    if (request.page !== undefined) {
      filesToKeep.set('index.html', { buffer: Buffer.from(request.page, 'utf8') })
    }

    const checksums: Record<string, string> = {}
    const fileList: string[] = []
    let totalSize = 0

    // Materialize files into nextDir
    for (const [fileName, spec] of filesToKeep.entries()) {
      const targetPath = join(nextDir, fileName)
      await mkdir(dirname(targetPath), { recursive: true })
      let buffer: Buffer
      if (spec.copyFromPrev) {
        buffer = await readFile(join(prevDir, fileName))
        await writeFile(targetPath, buffer)
      } else if (spec.buffer) {
        buffer = spec.buffer
        await writeFile(targetPath, buffer)
      } else {
        continue
      }
      checksums[fileName] = sha256(buffer)
      fileList.push(fileName)
      totalSize += buffer.byteLength
    }

    const newVersion: ArtifactVersion = {
      n: nextN,
      at: now,
      label: request.label ?? `Version ${nextN}`,
      agent: request.agent,
      cwd: request.cwd,
      files: fileList.sort(),
      size: totalSize,
      checksums,
      capabilities: request.capabilities ?? latest.capabilities,
    }

    if (request.title) artifact.title = request.title.trim()
    if (request.description !== undefined) artifact.description = request.description.trim()
    artifact.updated = now
    artifact.versions.push(newVersion)

    await writeAtomic(this.metaPath(artifact.id), JSON.stringify(artifact, null, 2))
    return artifact
  }

  async rollback(request: RollbackRequest): Promise<Artifact> {
    const artifact = await this.get(request.id)
    const targetVer = artifact.versions.find(v => v.n === request.targetVersion)
    if (!targetVer) {
      throw new Error(`artifacts: target rollback version ${request.targetVersion} not found in artifact ${request.id}`)
    }

    const files: Record<string, Buffer> = {}
    let page: string | undefined
    for (const fileName of targetVer.files) {
      const buf = await this.readFile(request.id, targetVer.n, fileName)
      if (fileName === 'index.html') {
        page = buf.toString('utf8')
      } else {
        files[fileName] = buf
      }
    }

    return await this.publish({
      id: request.id,
      page,
      files,
      capabilities: targetVer.capabilities,
      label: request.label ?? `Rollback to v${request.targetVersion}`,
      agent: request.agent,
    })
  }

  async delete(id: string): Promise<boolean> {
    try {
      const dir = this.artifactDir(id)
      await rm(dir, { recursive: true, force: true })
      return true
    } catch {
      return false
    }
  }
}
