import {afterEach, describe, expect, it, vi} from 'vitest'
import {DatabaseSync} from 'node:sqlite'
import {dbInit} from '../src/init/init'
import settingService from '../src/service/setting-service'
import userService from '../src/service/user-service'
import proxyService from '../src/service/proxy-service'
import kvObjService from '../src/service/kv-obj-service'
import {publicObjectKey} from '../src/utils/public-object-key'
import {prepareRelease} from '../scripts/prepare-production.mjs'

afterEach(() => vi.restoreAllMocks())

function sqliteContext(sqlite) {
    const db = {
        prepare(sql) {
            return {
                sql, args: [],
                bind(...args) { this.args = args; return this },
                async first() { return sqlite.prepare(sql).get(...this.args) },
                async run() { return {meta: sqlite.prepare(sql).run(...this.args)} },
            }
        },
        async batch(statements) {
            sqlite.exec('BEGIN')
            try {
                const results = []
                for (const statement of statements) results.push(await statement.run())
                sqlite.exec('COMMIT')
                return results
            } catch (error) {
                sqlite.exec('ROLLBACK')
                throw error
            }
        },
    }
    return {env: {db, jwt_secret: 'unit-secret'}, req: {param: () => 'unit-secret'}, text: value => value}
}

describe('v3.6.0 integration', () => {
    it('prepares release schema and cache over the deployment API without the public initializer', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        const sqlite = new DatabaseSync(':memory:')
        try {
            const c = sqliteContext(sqlite)
            await dbInit.intDB(c)
            for (const name of ['v2_3DB','v2_4DB','v2_5DB','v2_6DB','v2_7DB','v2_8DB','v3_0DB','v3_1DB','v3_2DB','v3_3DB','v3_4DB']) await dbInit[name](c)
            sqlite.exec(`UPDATE setting SET title='preserve title',auto_refresh=0,resend_tokens='{"example.com":"unit-key"}'`)
            const request = vi.fn(async (path, method, body) => {
                if (method === 'PUT') return {success:true}
                const results = body.sql.split(';').filter(sql => sql.trim()).map(sql => ({success:true,results:sqlite.prepare(sql).all()}))
                return {success:true,result:results}
            })
            const config = {account_id:'unit-account',d1_databases:[{binding:'db',database_id:'unit-db'}],kv_namespaces:[{binding:'kv',id:'unit-kv'}]}
            for (let i=0;i<2;i++) expect(await prepareRelease(request,config)).toEqual({prepared:true,autoRefresh:1})
            const cacheWrites = request.mock.calls.filter(call => call[1] === 'PUT')
            expect(cacheWrites).toHaveLength(2)
            expect(cacheWrites[0][0]).toBe('/accounts/unit-account/storage/kv/namespaces/unit-kv/values/setting%3A')
            expect(JSON.parse(cacheWrites[0][2])).toMatchObject({title:'preserve title',autoRefresh:1,loginVerify:1,loginVerifyCount:1,resendTokens:{'example.com':'unit-key'}})
            expect(request.mock.calls.every(call => !call[0].includes('/init/'))).toBe(true)
        } finally { sqlite.close() }
    })
    it.each([false, true])('upgrades a v3.4 schema and preserves settings, mail, trash, attachments and receipts (fork: %s)', async fork => {
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        vi.spyOn(settingService, 'refresh').mockResolvedValue()
        vi.spyOn(userService, 'initAdmin').mockResolvedValue()
        const sqlite = new DatabaseSync(':memory:')
        try {
            const c = sqliteContext(sqlite)
            await dbInit.intDB(c)
            for (const name of ['v2_3DB', 'v2_4DB', 'v2_5DB', 'v2_6DB', 'v2_7DB', 'v2_8DB', 'v3_0DB', 'v3_1DB', 'v3_2DB', 'v3_3DB', 'v3_4DB']) await dbInit[name](c)
            sqlite.exec(`UPDATE setting SET title='keep title', auto_refresh=30, resend_tokens='{"example.com":"fake-unit-key"}';
                INSERT INTO email(email_id,account_id,user_id,subject,content,resend_email_id,is_del) VALUES(42,7,7,'keep subject','keep body','provider-unit',1);
                INSERT INTO attachments(att_id,email_id,account_id,user_id,key) VALUES(1,42,7,7,'attachments/unit.pdf');`)
            if (fork) {
                await dbInit.engagementDB(c)
                await dbInit.trashDB(c)
                await dbInit.sourceHeadersDB(c)
                sqlite.exec(`UPDATE email SET open_count=2,click_count=1,deleted_at='2026-11-25 00:00:00',source_headers='saved headers';
                    INSERT INTO email_tracking_event(event_id,email_id,resend_email_id,event_type,occurred_at) VALUES('unit-open',42,'provider-unit','email.opened','2026-11-01');`)
            }
            for (let attempt = 0; attempt < 2; attempt++) expect(await dbInit.init(c)).toBe('success')
            const row = sqlite.prepare('SELECT * FROM email WHERE email_id=42').get()
            expect(row.content).toBe('keep body')
            expect(row.open_count).toBe(fork ? 2 : 0)
            expect(row.click_count).toBe(fork ? 1 : 0)
            expect(row.source_headers).toBe(fork ? 'saved headers' : null)
            expect(row.is_del).toBe(1)
            expect(row.deleted_at).toBeTruthy()
            if (fork) {
                expect(row.deleted_at).toBe('2026-11-25 00:00:00')
                expect(sqlite.prepare('SELECT count(*) AS n FROM email_tracking_event').get().n).toBe(1)
            }
            expect(sqlite.prepare('SELECT key FROM attachments WHERE att_id=1').get().key).toBe('attachments/unit.pdf')
            const settings = sqlite.prepare('SELECT * FROM setting').get()
            expect(settings.title).toBe('keep title')
            expect(settings.resend_tokens).toBe('{"example.com":"fake-unit-key"}')
            expect(settings.auto_refresh).toBe(2)
            expect(settings.login_verify).toBe(1)
            expect(settings.login_verify_count).toBe(1)
            expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE name='idx_email_user_create_time'").get()).toBeTruthy()
        } finally { sqlite.close() }
    })

    it('rewrites image URLs without fetching the tracker and restores original URLs before sending', async () => {
        const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network'))
        const key = await proxyService.signingKey({jwt_secret:'unit-key'})
        const html = '<img src="https://tracker.invalid/pixel.gif?recipient=unit">'
        const rewritten = await proxyService.applyRewrite(html, proxyService.rewriter(key, ''))
        expect(rewritten).toContain('/proxy?')
        expect(fetch).not.toHaveBeenCalled()
        expect(proxyService.restoreHtml(rewritten)).toContain('src="https://tracker.invalid/pixel.gif?recipient=unit"')
    })
})

describe('public object namespace boundary', () => {
    it.each(['setting:', 'auth-uid:1', 'public_key:', '../setting:', 'attachments/../setting:', 'attachments/%2e%2e/setting:', '%00attachments/a', '%E0%A4%A', 'https://tracker.invalid/a'])('rejects %s before reading KV', async key => {
        const getWithMetadata = vi.fn()
        expect(publicObjectKey(key)).toBeNull()
        expect(await kvObjService.getObj({env:{kv:{getWithMetadata}}},key)).toBeNull()
        expect(getWithMetadata).not.toHaveBeenCalled()
    })
    it.each(['attachments/a.pdf', 'static/background/a.png'])('retains saved file access for %s', async key => {
        const getWithMetadata = vi.fn(async () => ({value:new TextEncoder().encode('saved bytes'),metadata:{contentType:'application/pdf'}}))
        const response = await kvObjService.getObj({env:{kv:{getWithMetadata}}},key)
        expect(await response.text()).toBe('saved bytes')
        expect(getWithMetadata).toHaveBeenCalledWith(key,{type:'arrayBuffer'})
    })
})
