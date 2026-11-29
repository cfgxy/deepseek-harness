import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import {
  ArtifactConflictError,
  ArtifactDataSourceBridge,
  ArtifactStore,
  cleanPath,
  isValidId,
  newId,
  registerArtifactTools,
  wrapHtmlWithGrow,
} from '../src/artifacts/index.ts'
import { ConnectorSupervisor, type ReadConnector } from '../src/supervisor.ts'
import type { SourceConfig } from '../src/types.ts'

describe('Artifacts & Self-Growing Runtime', () => {
  let tempDir: string
  let store: ArtifactStore

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'dsh-artifacts-test-'))
    store = new ArtifactStore(tempDir)
  })

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true })
  })

  describe('ID generation & Path validation', () => {
    it('generates 26-character base32 identifiers', () => {
      for (let i = 0; i < 20; i++) {
        const id = newId()
        expect(id).toHaveLength(26)
        expect(isValidId(id)).toBe(true)
        expect(/^[a-z2-7]{26}$/.test(id)).toBe(true)
      }
    })

    it('validates IDs correctly', () => {
      expect(isValidId('abcdefghijklmnopqrstuvwxy1')).toBe(false) // '1' is not in base32
      expect(isValidId('abcdefghijklmnopqrstuvwxy8')).toBe(false) // '8' is not in base32
      expect(isValidId('abcdefghijklmnopqrstuvwxy2')).toBe(true)
      expect(isValidId('short')).toBe(false)
      expect(isValidId('toolongabcdefghijklmnopqrstuvwxyz123')).toBe(false)
      expect(isValidId('UPPERCASE1234567890ABCDEFGH')).toBe(false)
      expect(isValidId('../traversal')).toBe(false)
    })

    it('cleans and normalizes relative file paths', () => {
      expect(cleanPath('index.html')).toBe('index.html')
      expect(cleanPath('assets/styles.css')).toBe('assets/styles.css')
      expect(cleanPath('dist/bundle.js')).toBe('dist/bundle.js')
      expect(cleanPath('./app.js')).toBe('app.js')
      expect(cleanPath('/root/file.txt')).toBe('root/file.txt')
    })

    it('rejects path traversal attempts', () => {
      expect(() => cleanPath('../outside.txt')).toThrow('path traversal')
      expect(() => cleanPath('assets/../../etc/passwd')).toThrow('path traversal')
      expect(() => cleanPath('')).toThrow('non-empty string')
      expect(() => cleanPath('bad\0path')).toThrow('null byte')
    })
  })

  describe('ArtifactStore Lifecycle & Immutability', () => {
    it('publishes a new artifact (v1) with page and files', async () => {
      const artifact = await store.publish({
        title: 'Sales Dashboard',
        description: 'Monthly revenue overview',
        label: 'Initial release',
        page: '<h1>Sales 2026</h1>',
        files: {
          'data/sales.json': JSON.stringify({ revenue: 150000 }),
          'styles.css': 'body { font-family: sans-serif; }',
        },
        capabilities: {
          datasource: { allowedSources: ['pg_primary'], accessMode: 'ro' },
          storage: true,
        },
      })

      expect(artifact.id).toHaveLength(26)
      expect(artifact.title).toBe('Sales Dashboard')
      expect(artifact.description).toBe('Monthly revenue overview')
      expect(artifact.versions).toHaveLength(1)

      const v1 = artifact.versions[0]!
      expect(v1.n).toBe(1)
      expect(v1.label).toBe('Initial release')
      expect(v1.files).toEqual(['data/sales.json', 'index.html', 'styles.css'])
      expect(v1.checksums['index.html']).toBeDefined()
      expect(v1.checksums['data/sales.json']).toBeDefined()
      expect(v1.checksums['styles.css']).toBeDefined()
      expect(v1.capabilities?.datasource?.allowedSources).toEqual(['pg_primary'])

      // Read back file contents
      const pageBuf = await store.readFile(artifact.id, 1, 'index.html')
      expect(pageBuf.toString('utf8')).toBe('<h1>Sales 2026</h1>')
      const dataBuf = await store.readFile(artifact.id, 1, 'data/sales.json')
      expect(JSON.parse(dataBuf.toString('utf8'))).toEqual({ revenue: 150000 })
    })

    it('publishes v2 with file carry-over and explicit removals', async () => {
      const a1 = await store.publish({
        title: 'Report',
        page: '<h1>V1</h1>',
        files: {
          'config.json': '{"theme":"light"}',
          'legacy.txt': 'to be removed',
        },
      })

      // Update to v2: update page, delete legacy.txt, carry forward config.json
      const a2 = await store.publish({
        id: a1.id,
        page: '<h1>V2</h1>',
        files: {
          'legacy.txt': null, // explicit removal
          'new-widget.js': 'console.log("widget")',
        },
        label: 'Add widget and remove legacy',
      })

      expect(a2.versions).toHaveLength(2)
      const v2 = a2.versions[1]!
      expect(v2.n).toBe(2)
      expect(v2.files).toEqual(['config.json', 'index.html', 'new-widget.js'])

      // Verify v1 still intact (immutable)
      const v1Buf = await store.readFile(a1.id, 1, 'legacy.txt')
      expect(v1Buf.toString('utf8')).toBe('to be removed')

      // Verify carried forward file in v2
      const v2Config = await store.readFile(a1.id, 2, 'config.json')
      expect(v2Config.toString('utf8')).toBe('{"theme":"light"}')

      // Verify deleted file is gone from v2
      await expect(store.readFile(a1.id, 2, 'legacy.txt')).rejects.toThrow('not found')
    })

    it('enforces optimistic concurrency locking via base', async () => {
      const a1 = await store.publish({ page: '<h1>V1</h1>' })
      await store.publish({ id: a1.id, page: '<h1>V2</h1>' })

      // Attempt to publish on base 1 when newest is 2
      await expect(
        store.publish({
          id: a1.id,
          base: 1,
          page: '<h1>Conflict V3</h1>',
        }),
      ).rejects.toThrow(ArtifactConflictError)
    })

    it('enforces file-level ifMatch conflict detection', async () => {
      const a1 = await store.publish({
        page: '<h1>V1</h1>',
        files: { 'data.csv': 'a,b,c' },
      })
      const v1 = a1.versions[0]!
      const wrongChecksum = '0000000000000000000000000000000000000000000000000000000000000000'

      await expect(
        store.publish({
          id: a1.id,
          page: '<h1>V2</h1>',
          ifMatch: {
            'data.csv': wrongChecksum,
          },
        }),
      ).rejects.toThrow(ArtifactConflictError)

      // Succeeds with correct checksum
      const correctChecksum = v1.checksums['data.csv']!
      const a2 = await store.publish({
        id: a1.id,
        page: '<h1>V2</h1>',
        ifMatch: {
          'data.csv': correctChecksum,
        },
      })
      expect(a2.versions).toHaveLength(2)
    })

    it('supports arbitrary point rollback restoring past snapshot as new version', async () => {
      const a1 = await store.publish({
        title: 'App',
        page: '<h1>Version 1 (Working)</h1>',
        files: { 'app.js': 'const v = 1;' },
        capabilities: { storage: true },
      })

      const a2 = await store.publish({
        id: a1.id,
        page: '<h1>Version 2 (Broken)</h1>',
        files: { 'app.js': 'throw new Error("bad bug");' },
      })
      expect(a2.versions).toHaveLength(2)

      // Roll back to version 1
      const a3 = await store.rollback({
        id: a1.id,
        targetVersion: 1,
      })

      expect(a3.versions).toHaveLength(3)
      const v3 = a3.versions[2]!
      expect(v3.n).toBe(3)
      expect(v3.label).toBe('Rollback to v1')
      expect(v3.capabilities?.storage).toBe(true)

      const restoredPage = await store.readFile(a1.id, 3, 'index.html')
      expect(restoredPage.toString('utf8')).toBe('<h1>Version 1 (Working)</h1>')

      const restoredApp = await store.readFile(a1.id, 3, 'app.js')
      expect(restoredApp.toString('utf8')).toBe('const v = 1;')
    })

    it('lists artifacts sorted by updated descending', async () => {
      const a1 = await store.publish({ title: 'First Artifact', page: '<p>1</p>' })
      const a2 = await store.publish({ title: 'Second Artifact', page: '<p>2</p>' })

      // Update first artifact so it becomes newest
      await store.publish({ id: a1.id, page: '<p>1 updated</p>' })

      const list = await store.list()
      expect(list).toHaveLength(2)
      expect(list[0]!.id).toBe(a1.id)
      expect(list[1]!.id).toBe(a2.id)
    })
  })

  describe('ArtifactDataSourceBridge & Credential Shielding', () => {
    let supervisor: ConnectorSupervisor
    let bridge: ArtifactDataSourceBridge

    const mockPostgresConnector: ReadConnector = {
      kind: 'postgresql',
      probe: async () => {},
      execute: async (req) => {
        if (req.request.operation === 'sql.query') {
          return {
            truncated: false,
            data: [{ id: 1, name: 'Alice', role: 'admin' }],
          }
        }
        return { truncated: false, data: [] }
      },
    }

    const mockSources: SourceConfig[] = [
      {
        id: 'pg_prod',
        revision: '1',
        kind: 'postgresql',
        label: 'Production DB',
        enabled: true,
        credentialRef: 'pg_cred',
        connection: { host: '127.0.0.1', database: 'fixture' },
        policy: { maxBytes: 1048576, maxRows: 100, accessMode: 'ro' },
      },
      {
        id: 'pg_secret',
        revision: '1',
        kind: 'postgresql',
        label: 'Confidential Finance DB',
        enabled: true,
        credentialRef: 'secret_cred',
        connection: { host: '127.0.0.1', database: 'fixture' },
        policy: { maxBytes: 1048576, maxRows: 100, accessMode: 'ro' },
      },
    ]

    beforeEach(() => {
      supervisor = new ConnectorSupervisor(
        mockSources,
        [mockPostgresConnector],
        { resolve: async () => ({ value: 'password123' }) },
      )
      bridge = new ArtifactDataSourceBridge(supervisor, store)
    })

    it('rejects data queries if datasource capability is not granted', async () => {
      const artifact = await store.publish({
        title: 'No Cap App',
        page: '<h1>Hello</h1>',
        capabilities: { storage: true },
      })

      await expect(
        bridge.executeQuery(artifact.id, 1, {
          sourceId: 'pg_prod',
          operation: 'sql.query',
          input: { sql: 'SELECT * FROM users' },
        }),
      ).rejects.toThrow('does not have datasource capability')
    })

    it('filters data sources based on allowedSources capability', async () => {
      const artifact = await store.publish({
        title: 'Scoped App',
        page: '<h1>Hello</h1>',
        capabilities: {
          datasource: {
            allowedSources: ['pg_prod'],
            accessMode: 'ro',
          },
        },
      })

      const sources = await bridge.listSources(artifact.id, 1)
      expect(sources).toHaveLength(1)
      expect(sources[0]!.id).toBe('pg_prod')

      // Querying allowed source succeeds
      const result = await bridge.executeQuery(artifact.id, 1, {
        sourceId: 'pg_prod',
        operation: 'sql.query',
        input: { sql: 'SELECT * FROM users' },
      })
      expect(result.data).toEqual([{ id: 1, name: 'Alice', role: 'admin' }])
      // Result contains no credentials or internal connection strings
      expect((result as unknown as Record<string, unknown>).credential).toBeUndefined()
      expect((result as unknown as Record<string, unknown>).password).toBeUndefined()

      // Querying unlisted source is strictly rejected
      await expect(
        bridge.executeQuery(artifact.id, 1, {
          sourceId: 'pg_secret',
          operation: 'sql.query',
          input: { sql: 'SELECT * FROM balances' },
        }),
      ).rejects.toThrow("access to data source 'pg_secret' is denied")
    })

    it('enforces read-only SQL guard in bridge', async () => {
      const artifact = await store.publish({
        title: 'Read Only App',
        page: '<h1>Hello</h1>',
        capabilities: {
          datasource: {
            allowedSources: ['pg_prod'],
            accessMode: 'ro',
          },
        },
      })

      await expect(
        bridge.executeQuery(artifact.id, 1, {
          sourceId: 'pg_prod',
          operation: 'sql.query',
          input: { sql: 'DELETE FROM users WHERE id = 1' },
        }),
      ).rejects.toThrow('write SQL operations are forbidden')
    })
  })

  describe('Runtime Contract & wrapHtmlWithGrow', () => {
    it('wraps HTML with grow bootstrap script and environment', () => {
      const rawHtml = '<!DOCTYPE html><html><head><title>Test</title></head><body>Content</body></html>'
      const wrapped = wrapHtmlWithGrow(rawHtml, {
        artifactId: 'abcdefghijklmnopqrstuvwxy2',
        version: 1,
        capabilities: {
          datasource: { allowedSources: ['pg_prod'] },
          storage: true,
        },
      })

      expect(wrapped).toContain('<!-- BEGIN GROW ARTIFACT RUNTIME -->')
      expect(wrapped).toContain('abcdefghijklmnopqrstuvwxy2')
      expect(wrapped).toContain('window.grow = {')
      expect(wrapped).toContain('storageCapability')
      expect(wrapped).toContain('datasourceCapability')
    })
  })

  describe('Cordis MCP Tools Registration', () => {
    it('registers and executes artifact MCP tools in Cordis context', async () => {
      const ctx = new Context()
      ctx.provide('credentials', { resolve: async () => undefined } as never)
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(NativeToolExecutor)

      const supervisor = new ConnectorSupervisor([], [], { resolve: async () => undefined })
      const bridge = new ArtifactDataSourceBridge(supervisor, store)

      registerArtifactTools(ctx, () => store, () => bridge)

      // Tools registered: artifact_publish, artifact_get, artifact_read_file, artifact_list, artifact_rollback, artifact_query_datasource
      expect(ctx.tools.get('artifact_publish')).toBeDefined()
      expect(ctx.tools.get('artifact_get')).toBeDefined()
      expect(ctx.tools.get('artifact_read_file')).toBeDefined()
      expect(ctx.tools.get('artifact_list')).toBeDefined()
      expect(ctx.tools.get('artifact_rollback')).toBeDefined()
      expect(ctx.tools.get('artifact_query_datasource')).toBeDefined()

      await ctx.fiber.dispose()
    })
  })
})
