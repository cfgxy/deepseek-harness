import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ArtifactConflictError,
  ArtifactDataSourceBridge,
  ArtifactStore,
  EnterpriseRuntimeService,
  wrapHtmlWithGrow,
  type DataSourceExecutor,
} from '../src/index.ts'

describe('enterprise runtime - artifacts & self-growing runtime', () => {
  let tmpDir: string
  let store: ArtifactStore

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'artifacts-spec-'))
    store = new ArtifactStore(tmpDir)
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  describe('ArtifactStore (immutable snapshots & optimistic concurrency)', () => {
    it('creates initial artifact v1 with default index.html and custom files', async () => {
      const artifact = await store.publish({
        title: 'Sales Dashboard',
        description: 'Monthly enterprise revenue breakdown',
        page: '<!DOCTYPE html><html><head><title>Sales</title></head><body><h1>Sales v1</h1></body></html>',
        files: {
          'data.json': JSON.stringify({ revenue: 100000 }),
          'style.css': 'body { background: #fff; }',
        },
        capabilities: {
          datasource: { allowedSources: ['pg-main'], accessMode: 'ro' },
          storage: true,
        },
      })

      expect(artifact.id).toHaveLength(26)
      expect(artifact.title).toBe('Sales Dashboard')
      expect(artifact.description).toBe('Monthly enterprise revenue breakdown')
      expect(artifact.versions).toHaveLength(1)

      const v1 = artifact.versions[0]!
      expect(v1.n).toBe(1)
      expect(v1.files).toEqual(['data.json', 'index.html', 'style.css'])
      expect(v1.capabilities?.datasource?.allowedSources).toEqual(['pg-main'])
      expect(v1.capabilities?.storage).toBe(true)

      const indexBuf = await store.readFile(artifact.id, 1, 'index.html')
      expect(indexBuf.toString('utf8')).toContain('Sales v1')

      const dataBuf = await store.readFile(artifact.id, 1, 'data.json')
      expect(JSON.parse(dataBuf.toString('utf8'))).toEqual({ revenue: 100000 })
    })

    it('rejects path traversal attacks on file names', async () => {
      await expect(
        store.publish({
          title: 'Path Traversal Test',
          files: {
            '../escaped.txt': 'malicious content',
          },
        }),
      ).rejects.toThrow('path traversal rejected')

      await expect(
        store.publish({
          title: 'Null Byte Test',
          files: {
            'foo\0bar.txt': 'evil',
          },
        }),
      ).rejects.toThrow('null byte')
    })

    it('creates version v2 with inherited files and incremental updates', async () => {
      const v1 = await store.publish({
        title: 'Metrics App',
        page: '<h1>V1</h1>',
        files: {
          'config.json': '{"theme":"light"}',
          'chart.js': 'console.log("chart v1")',
        },
      })

      const v2 = await store.publish({
        id: v1.id,
        label: 'Upgrade chart to v2 and change theme',
        page: '<h1>V2</h1>',
        files: {
          'config.json': '{"theme":"dark"}',
        },
      })

      expect(v2.versions).toHaveLength(2)
      expect(v2.versions[1]!.n).toBe(2)
      expect(v2.versions[1]!.files).toEqual(['chart.js', 'config.json', 'index.html'])

      const chartBuf = await store.readFile(v1.id, 2, 'chart.js')
      expect(chartBuf.toString('utf8')).toBe('console.log("chart v1")')

      const configBuf = await store.readFile(v1.id, 2, 'config.json')
      expect(configBuf.toString('utf8')).toBe('{"theme":"dark"}')

      const v1Index = await store.readFile(v1.id, 1, 'index.html')
      const v2Index = await store.readFile(v1.id, 2, 'index.html')
      expect(v1Index.toString('utf8')).toBe('<h1>V1</h1>')
      expect(v2Index.toString('utf8')).toBe('<h1>V2</h1>')
    })

    it('enforces optimistic concurrency control with base version and ifMatch checksums', async () => {
      const art = await store.publish({
        title: 'Concurrent App',
        page: '<h1>Original</h1>',
        files: { 'app.js': 'const x = 1;' },
      })

      const latestVer = art.versions[0]!
      const originalChecksum = latestVer.checksums['app.js']

      await expect(
        store.publish({
          id: art.id,
          base: 99,
          page: '<h1>Stale write</h1>',
        }),
      ).rejects.toThrow(ArtifactConflictError)

      await expect(
        store.publish({
          id: art.id,
          ifMatch: {
            'app.js': 'incorrect_sha256_hash',
          },
          page: '<h1>Conflicting write</h1>',
        }),
      ).rejects.toThrow(ArtifactConflictError)

      const success = await store.publish({
        id: art.id,
        base: 1,
        ifMatch: {
          'app.js': originalChecksum!,
        },
        page: '<h1>Safe update</h1>',
      })
      expect(success.versions).toHaveLength(2)
    })

    it('performs arbitrary rollback to historical snapshot and creates new immutable head', async () => {
      const art = await store.publish({
        title: 'Rollback Target',
        page: '<h1>Version 1 State</h1>',
        files: { 'common.js': 'console.log("v1")' },
      })

      await store.publish({
        id: art.id,
        page: '<h1>Version 2 State (Broken)</h1>',
        files: { 'common.js': 'throw new Error("broken")' },
      })

      const rolledBack = await store.rollback({
        id: art.id,
        targetVersion: 1,
        label: 'Revert broken v2 back to stable v1',
      })

      expect(rolledBack.versions).toHaveLength(3)
      const v3 = rolledBack.versions[2]!
      expect(v3.n).toBe(3)
      expect(v3.label).toBe('Revert broken v2 back to stable v1')

      const pageV3 = await store.readFile(art.id, 3, 'index.html')
      expect(pageV3.toString('utf8')).toBe('<h1>Version 1 State</h1>')

      const commonV3 = await store.readFile(art.id, 3, 'common.js')
      expect(commonV3.toString('utf8')).toBe('console.log("v1")')
    })
  })

  describe('wrapHtmlWithGrow (Sandbox runtime contract injection)', () => {
    it('injects window.grow runtime contract into HTML head', () => {
      const originalHtml = '<!DOCTYPE html><html><head><title>Test</title></head><body><h1>App</h1></body></html>'
      const wrapped = wrapHtmlWithGrow(originalHtml, {
        artifactId: 'abc123def456ghi789jkl012mn',
        version: 1,
        capabilities: {
          datasource: { allowedSources: ['mysql-db'], accessMode: 'ro' },
          storage: true,
          sample: true,
        },
      })

      expect(wrapped).toContain('<!-- BEGIN GROW ARTIFACT RUNTIME -->')
      expect(wrapped).toContain('window.__GROW_ENV__ = {"artifactId":"abc123def456ghi789jkl012mn","version":1')
      expect(wrapped).toContain('window.grow = {')
      expect(wrapped).toContain('datasource:')
      expect(wrapped).toContain('<!-- END GROW ARTIFACT RUNTIME -->')
    })

    it('wraps HTML lacking head tags cleanly', () => {
      const bareHtml = '<div>Bare markup</div>'
      const wrapped = wrapHtmlWithGrow(bareHtml, {
        artifactId: 'xyz123',
        version: 2,
      })

      expect(wrapped).toContain('<head>')
      expect(wrapped).toContain('window.grow = {')
      expect(wrapped).toContain('<div>Bare markup</div>')
    })
  })

  describe('ArtifactDataSourceBridge (Credential-shielded data access)', () => {
    it('enforces allowedSources whitelist and blocks write queries in read-only mode', async () => {
      const art = await store.publish({
        title: 'Analytics View',
        capabilities: {
          datasource: {
            allowedSources: ['warehouse-pg'],
            accessMode: 'ro',
            maxRows: 50,
            maxBytes: 1024,
          },
        },
      })

      let executedQuery: unknown
      const mockExecutor: DataSourceExecutor = {
        list: () => [
          { id: 'warehouse-pg', revision: 'r1', kind: 'postgresql', label: 'Warehouse PG', enabled: true },
          { id: 'secret-db', revision: 'r1', kind: 'mysql', label: 'Secret DB', enabled: true },
        ],
        inspect: (id: string) => ({
          id,
          revision: 'r1',
          kind: 'postgresql',
          label: 'Warehouse PG',
          enabled: true,
          policy: { maxBytes: 1024, maxRows: 50 },
        }),
        execute: async (req) => {
          executedQuery = req
          return {
            source: { id: req.sourceId, revision: 'r1' },
            data: [{ count: 42 }],
            truncated: false,
          }
        },
      }

      const bridge = new ArtifactDataSourceBridge(mockExecutor, store)

      const sources = await bridge.listSources(art.id)
      expect(sources).toHaveLength(1)
      expect(sources[0]!.id).toBe('warehouse-pg')

      await expect(bridge.inspectSource(art.id, 'secret-db')).rejects.toThrow(
        "access to data source 'secret-db' is denied",
      )

      await expect(
        bridge.executeQuery(art.id, 1, {
          sourceId: 'warehouse-pg',
          operation: 'sql.query',
          input: { sql: 'DELETE FROM accounts WHERE id = 1' },
        }),
      ).rejects.toThrow('write SQL operations are forbidden in read-only mode')

      const result = await bridge.executeQuery(art.id, 1, {
        sourceId: 'warehouse-pg',
        operation: 'sql.query',
        input: { sql: 'SELECT COUNT(*) as count FROM accounts' },
        maxRows: 100,
      })

      expect(result.data).toEqual([{ count: 42 }])
      expect(executedQuery).toMatchObject({
        sourceId: 'warehouse-pg',
        maxRows: 50,
        maxBytes: 1024,
      })
    })

    it('permits write SQL when accessMode is explicitly rw', async () => {
      const art = await store.publish({
        title: 'RW Dashboard',
        capabilities: {
          datasource: {
            allowedSources: ['crm-mysql'],
            accessMode: 'rw',
          },
        },
      })

      const mockExecutor: DataSourceExecutor = {
        execute: async req => ({
          source: { id: req.sourceId, revision: 'r1' },
          data: { affectedRows: 1 },
          truncated: false,
        }),
      }

      const bridge = new ArtifactDataSourceBridge(mockExecutor, store)

      const res = await bridge.executeQuery(art.id, 1, {
        sourceId: 'crm-mysql',
        operation: 'sql.query',
        input: { sql: 'UPDATE customers SET status = "active" WHERE id = 10' },
      })

      expect(res.data).toEqual({ affectedRows: 1 })
    })
  })

  describe('Cordis Tool Registration & Service Integration', () => {
    let ctx: Context
    let service: EnterpriseRuntimeService

    beforeEach(async () => {
      ctx = new Context()
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(EnterpriseRuntimeService, { storageDir: tmpDir })
      await ctx.enterpriseRuntime.load()
      service = ctx.enterpriseRuntime
    })

    afterEach(async () => {
      await ctx.fiber.dispose()
    })

    it('registers all 6 enterprise artifact tools onto ctx.tools and executes them', async () => {
      const toolNames = [
        'enterprise_artifact_publish',
        'enterprise_artifact_get',
        'enterprise_artifact_read_file',
        'enterprise_artifact_list',
        'enterprise_artifact_rollback',
        'enterprise_artifact_query_datasource',
      ]

      for (const name of toolNames) {
        expect(ctx.tools.get(name)).toBeDefined()
      }

      const publishTool = ctx.tools.get('enterprise_artifact_publish')!
      const created = (await publishTool.execute(
        {
          title: 'Integrated Dashboard',
          description: 'Live testing enterprise tool registration',
          page: '<h1>Live Dashboard</h1>',
        },
        { signal: new AbortController().signal } as never,
      )) as Record<string, unknown>

      expect(created.id).toBeDefined()
      const artifactId = String(created.id)

      const getTool = ctx.tools.get('enterprise_artifact_get')!
      const fetched = (await getTool.execute(
        { id: artifactId },
        { signal: new AbortController().signal } as never,
      )) as Record<string, unknown>

      expect(fetched.title).toBe('Integrated Dashboard')

      const readFileTool = ctx.tools.get('enterprise_artifact_read_file')!
      const fileRes = (await readFileTool.execute(
        { id: artifactId, path: 'index.html' },
        { signal: new AbortController().signal } as never,
      )) as { content: string }

      expect(fileRes.content).toBe('<h1>Live Dashboard</h1>')

      const listTool = ctx.tools.get('enterprise_artifact_list')!
      const listRes = (await listTool.execute(
        {},
        { signal: new AbortController().signal } as never,
      )) as { items: unknown[] }

      expect(listRes.items).toHaveLength(1)

      const rendered = await service.renderArtifact(artifactId)
      expect(rendered).toContain('window.grow = {')
      expect(rendered).toContain('<h1>Live Dashboard</h1>')
    })
  })
})
