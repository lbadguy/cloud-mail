import {readFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {getTableColumns} from 'drizzle-orm'
import setting from '../src/entity/setting.js'

// Use the deployment's Cloudflare API authorization, not a secret in a public URL.
// This release only needs additive columns/indexes and the existing settings cache.
export async function prepareRelease(request, config) {
    const base = `/accounts/${config.account_id}`
    const db = config.d1_databases.find(item => item.binding === 'db')
    const kv = config.kv_namespaces.find(item => item.binding === 'kv')
    if (!db || !kv) throw new Error('Production database/KV bindings are missing')
    const query = async sql => {
        const result = await request(`${base}/d1/database/${db.database_id}/query`, 'POST', {sql})
        if (!result.success || result.result.some(item => !item.success)) throw new Error('Release database query failed')
        return result.result
    }
    for (const [table, column, declaration] of [
        ['email', 'source_headers', 'TEXT'],
        ['setting', 'login_verify', 'INTEGER NOT NULL DEFAULT 1'],
        ['setting', 'login_verify_count', 'INTEGER NOT NULL DEFAULT 1'],
    ]) {
        const rows = await query(`SELECT name FROM pragma_table_info('${table}') WHERE name = '${column}'`)
        if (!rows[0].results.length) await query(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`)
    }
    await query(`CREATE INDEX IF NOT EXISTS idx_email_user_create_time ON email(user_id, create_time);
        CREATE INDEX IF NOT EXISTS idx_email_to_email_nocase ON email(to_email COLLATE NOCASE);
        CREATE INDEX IF NOT EXISTS idx_email_send_email_nocase ON email(send_email COLLATE NOCASE);
        UPDATE setting SET auto_refresh = CASE WHEN auto_refresh = 0 THEN 1 ELSE 2 END WHERE auto_refresh NOT IN (1, 2)`)
    const columns = Object.entries(getTableColumns(setting))
    const rows = await query(`SELECT ${columns.map(([key, column]) => `"${column.name}" AS "${key}"`).join(', ')} FROM setting`)
    if (rows[0].results.length !== 1) throw new Error('Expected exactly one existing settings row')
    const settings = rows[0].results[0]
    settings.resendTokens = JSON.parse(settings.resendTokens)
    settings.r2Domain = ''
    const written = await request(`${base}/storage/kv/namespaces/${kv.id}/values/setting%3A`, 'PUT', JSON.stringify(settings), 'application/octet-stream')
    if (!written.success) throw new Error('Settings cache refresh failed')
    return {prepared: true, autoRefresh: settings.autoRefresh}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    if (!process.argv.includes('--apply')) throw new Error('Use --apply to prepare the configured production release')
    const config = JSON.parse(await readFile(new URL('../wrangler.production.jsonc', import.meta.url), 'utf8'))
    if (config.name !== 'lc7c-cloud-mail' || config.account_id !== process.env.CLOUDFLARE_ACCOUNT_ID) throw new Error('Production account does not match configuration')
    const token = process.env.CLOUDFLARE_API_TOKEN
    if (!token) throw new Error('Cloudflare deployment authorization is missing')
    const request = async (path, method, body, contentType = 'application/json') => {
        const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
            method, headers: {Authorization: `Bearer ${token}`, 'Content-Type': contentType},
            body: contentType === 'application/json' ? JSON.stringify(body) : body,
        })
        if (!response.ok) throw new Error(`Cloudflare release preparation failed: HTTP ${response.status}`)
        return response.json()
    }
    console.log(JSON.stringify(await prepareRelease(request, config)))
}
