// THE JTAO BACKEND RUNTIME v2 (async store; contract v1 + GET /api/_demo: docs/design/backend_scaffold/CONTRACT.md). One file, no dependencies: Node 22's node:http + node:sqlite.
// v2: every database read / write of the runtime goes through ONE async interface, store = sqliteStore(new DatabaseSync(path)):
//   await store.get(sql, params) -> row | undefined, .all -> rows, .run -> { changes, lastId }, .exec(sql) (multi-statement DDL), .tx(async (t) => ...) all-or-nothing
//   (BEGIN IMMEDIATE / COMMIT / ROLLBACK; a nested tx reuses the open one; while a tx is open every other caller's store call waits for it, so no other request's
//   statement can land inside it). Same SQL text (SQLite dialect) as v1.
// It reads backend/api.json and serves, on $PORT, the app's frontend AND a REST API for every resource in the manifest:
//   GET /api/health, GET /api/_demo (preview only: the demo login), /api/auth/{register,login,logout,me}, GET|POST <path>, GET|PATCH|DELETE <path>/<id>
// Tables are created (and new fields added) from the manifest at start; backend/migrations/*.sql run once each, in name order, after that.
// Seed rows go in when a table is empty; the demo user is created with an scrypt hash (never a plaintext password, the demo one included).
// Custom endpoints: backend/routes.js (optional) exports default ({ db, store, api, json, readBody, currentUser, currentUserAsync, migrate }) => async (req, res, url) => handled?
// (v2: db, currentUser and migrate stay SYNCHRONOUS exactly as in v1, so a v1 routes.js runs unchanged; store / currentUserAsync are the async forms)
// (migrate: tables + missing columns, THEN indexes -- idempotent, safe on an existing database; see SAFE MIGRATIONS below)
// The database is backend/data.db (DATABASE_PATH overrides) in rollback-journal mode, so a copy of the workspace always holds a whole database.
import http from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { scryptSync, randomBytes, timingSafeEqual, createHash } from 'node:crypto'
import { readFileSync, existsSync, readdirSync, statSync, realpathSync, writeFileSync, renameSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createGzip } from 'node:zlib'
import { join, dirname, extname, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const api = JSON.parse(readFileSync(join(HERE, 'api.json'), 'utf8'))
const RES = api.resources || []
// v1e (10-22, exec: the apps host IGNORES a deploy's env -- an app's env is fixed: PORT, DATABASE_PATH, NODE_ENV, JTAO_ALLOW_HOSTS, JTAO_IPC, TZ; values set through the host's
// secrets route arrive as the frozen globalThis.tao1.secrets before this file runs). So every APP_* setting is read from process.env OR the host's secrets, and an app running
// under the apps host IS published (JTAO_IPC is set only there). Before v1e a published roles app never saw APP_PUBLISHED and ran the PREVIEW rule: its first sign-up was admin.
function setting (k) {
  const v = process.env[k]; if (typeof v === 'string' && v !== '') return v
  const s = globalThis.tao1?.secrets; let x
  try { x = typeof s?.get === 'function' ? s.get(k) : s ? s[k] : undefined } catch { x = undefined }
  return typeof x === 'string' && x !== '' ? x : undefined
}
const ON_APPS_HOST = typeof process.env.JTAO_IPC === 'string' && process.env.JTAO_IPC !== ''
// FAIL CLOSED (James AI 10-22): an app is a PREVIEW only when the preview worker says so -- APP_PREVIEW=1 in the PROCESS env (never read from the app's secrets: an owner-set
// secret must not turn a published app back into a preview), and never under the apps host or with APP_PUBLISHED. Everything else is PUBLISHED.
const IS_PREVIEW = process.env.APP_PREVIEW === '1' && !ON_APPS_HOST && setting('APP_PUBLISHED') !== '1'
const AUTH = { mode: 'session', required: false, ...(api.auth || {}) }
const SESSION = AUTH.mode === 'session'
// ---- ROLES (optional; absent = no roles, today's behaviour): auth.roles (first = most powerful, must hold "admin"), auth.default_role, resource.access ----
const EXPLICIT_ROLES = Boolean(SESSION && Array.isArray(AUTH.roles) && AUTH.roles.length)
// IMPLIED ROLES (APP_SAFE_SIGNUP_IMPLIED=1, v1c; B13 10-22 HR onboarding: a fresh stranger read every employee and changed / deleted other people's rows): an app WITHOUT
// auth.roles, with sign-in, open sign-up and at least one SHARED resource runs as roles ["admin","staff","customer"]: the first preview account is admin (the builder), the
// demo login is staff in the preview, a self-signup is a customer (SAFE SIGNUP access below); a PUBLISHED app gets its admin only through the owner's claim link -- so the
// platform sets this flag ONLY together with the claim flow (SITE_APPS_ROLES_SETUP), never alone (Master 10-22: never lock owners out). A job-title "role" field stays allowed.
const IMPLIED_ROLES = !EXPLICIT_ROLES && SESSION && setting('APP_SAFE_SIGNUP_IMPLIED') === '1' && AUTH.signup !== 'closed' && RES.some((r) => !r.owner_scoped)
const ROLES = EXPLICIT_ROLES ? AUTH.roles : IMPLIED_ROLES ? ['admin', 'staff', 'customer'] : null
// SAFE SIGNUP (APP_SAFE_SIGNUP=1, set by the platform for new builds; B11 10-22: every self-signup was staff and read every customer): with roles on and no explicit
// auth.default_role, a self-signup gets the LEAST role -- "customer" / "client" / "member" / "user" / "guest" when the app lists one, else an added "customer" role --
// and a resource with no access rule lets that role reach only ITS OWN rows (owner_scoped) or only read (a catalogue); every other role keeps full access.
const SAFE_SIGNUP = setting('APP_SAFE_SIGNUP') === '1' || IMPLIED_ROLES
if (SAFE_SIGNUP && ROLES && !AUTH.default_role && !ROLES.some((x) => ['customer', 'client', 'member', 'user', 'guest'].includes(x))) ROLES.push('customer')
const DEFAULT_ROLE = ROLES ? (AUTH.default_role || (SAFE_SIGNUP ? ROLES.find((x) => ['customer', 'client', 'member', 'user', 'guest'].includes(x)) : null) || ROLES[ROLES.length - 1]) : null
// OWNER ROWS (kits3 10-29, Master P0 privacy; cod-50's bike app: every CUSTOMER read every customer's bookings, phone included): on an owner_scoped table a role LISTED in
// a verb used to see EVERY row -- right for an admin-granted role (staff, admin), wrong for a role anyone gets by signing up (the default role: body.role is never read at
// register). Now a self-signup role listed in read / list / update / delete reaches its OWN rows only; all rows only when the resource names it in "all_rows" on purpose.
// APP_OWNER_ROWS=0 (process env only, never an app secret) = the old rule. APP_ADMIN_SEES_ALL=1 (default off, the founder's pending call): "admin" may read / list every row
// of an owner_scoped table even when not listed, unless the resource says "private": true; writes unchanged.
const OWNER_ROWS = process.env.APP_OWNER_ROWS !== '0'
const ADMIN_SEES_ALL = process.env.APP_ADMIN_SEES_ALL === '1'
const PG_SAFE_LASTID = String(setting('APP_PG_SAFE_LASTID') || 'on').trim().toLowerCase() !== 'off'
const PG_MIGRATE = String(setting('APP_PG_MIGRATE') || 'on').trim().toLowerCase() !== 'off' // harness2 11-23 LD 212b (harness5 20efde8e: 'Create publication' 500, row NOT stored): migrate() on Postgres creates what it is given; 'off' = the old no-op // harness2 11-23 LD 212 (first save 500 'lastval is not yet defined in this session'): default ON; 'off' = the old blind SELECT lastval()
const SIGNED_OUT_PUBLIC_READ = String(setting('APP_SIGNED_OUT_PUBLIC_READ') || 'on').trim().toLowerCase() !== 'off' // D1081 (founder P0 #1): default ON; 'off' = the old rule ('any' = signed-in only)
const PUBLISHED_PUBLIC_READ = setting('APP_PUBLISHED_PUBLIC_READ') === '1' // kits3 11-21 (row 259: a flower store's journal 401 for visitors): default off. On: rows the owner marked PUBLISHED are public READ on every app (posts, products, menus, classes); drafts, orders, subscribers (no published marker, or personal data) stay closed
/** the published marker of R: a bool field published / is_published / live, or an enum status holding 'published' -> {sql, args}, else null (never for a private or personal-data resource) */
function publishedCond (r) { if (r.private === true || hasPersonalData(r)) return null; const fs = r.fields || []; const b = fs.find((f) => f.type === 'bool' && /^(published|is_published|live|visible)$/.test(f.name)); if (b) return { sql: `${q(b.name)} = 1`, args: [] }; const e = fs.find((f) => f.type === 'enum' && /^(status|state)$/.test(f.name) && Array.isArray(f.values) && f.values.includes('published')); return e ? { sql: `${q(e.name)} = ?`, args: ['published'] } : null }
const SIGNUP_FLOOR = process.env.APP_SIGNUP_ROW_FLOOR === '1' // default off; =0/unset = today. Floor for the self-signup role on a non-owner_scoped table with personal fields or private:true (see accessScope)
// ADMIN INHERITS THE DEFAULT ROLE (launch suite 11-04, notes app a672fd56: access ["customer"] on every verb, the FIRST preview sign-up is admin (the builder's seat), admin is in no list -> "Your account cannot do this" on the app's only feature;
// APP_ADMIN_INHERITS_DEFAULT=1 from the worker's CODE_APP_ADMIN_INHERITS_DEFAULT, default off): an admin whose role no access list names is treated as the DEFAULT role for that list when the list names it (admin >= member), with exactly the rights and row scope that role has: no more, no less.
const ADMIN_INHERITS = process.env.APP_ADMIN_INHERITS_DEFAULT === '1'
// PARENT SCOPE (row 945, the Client / Practitioner kit; APP_PARENT_SCOPE=1 from the worker's CODE_APP_PARENT_SCOPE, default off = a resource's `scope` key is ignored and nothing changes): a resource may say
// "scope": "parent:<ref field>" (e.g. messages -> "parent:conversation_id"). A signed-in caller then ALSO READS / LISTS the rows whose referenced parent row they may READ under the parent's own access rule
// (a client sees the practitioner's reply in their own conversation, never another client's). Reads only: update / delete / create stay owner-only, and a create must still point at a parent the caller can read.
const PARENT_SCOPE = process.env.APP_PARENT_SCOPE === '1'
const PARENT_SCOPE_RX = /^parent:([a-z][a-z0-9_]{0,30})$/
// EXPOSE OWNER (row 945, kits3's practitioner dashboard; APP_EXPOSE_OWNER=1 from the worker's CODE_APP_EXPOSE_OWNER, default off = owner_id is removed from every row as always): a resource may say
// "expose_owner": ["practitioner", "admin"]. For a caller whose role is in that list, rows owned by SOMEONE ELSE come back with owner_id and owner_name (the user's display name; never the email). The owner's
// own rows and every other role are unchanged (a client's rows carry nothing new). Roles are checked against auth.roles at boot.
const EXPOSE_OWNER = process.env.APP_EXPOSE_OWNER === '1'
const exposeOwnerTo = (r, viewer, row) => Boolean(EXPOSE_OWNER && Array.isArray(r.expose_owner) && viewer && r.expose_owner.includes(viewer.role) && row && row.owner_id != null && row.owner_id !== viewer.id)
const effRole = (user, list) => (ADMIN_INHERITS && user && user.role === 'admin' && ROLES && ROLES.includes('admin') && !list.includes('admin') && !list.includes('any') && !list.includes('public') && list.includes(DEFAULT_ROLE) ? DEFAULT_ROLE : user.role)
// NULL-OWNER STAFF (kits3 10-31, tracker rows 156/173; APP_NULL_OWNER_STAFF=1 from the worker's CODE_APP_NULL_OWNER_STAFF, default off): a ROLES app's owner_scoped seed rows have
// owner_id NULL (the business's sample rows, see the seed below) -- a PROMOTED account (any role but the self-signup default: admin, staff) whose rule scopes it to its own
// rows ("owner", or "any" on an owner_scoped table) could not see them at all (cod-50's bike app: admin blind to slots + bookings). On: such an account also READS / LISTS the
// owner-less rows of a non-private resource. Writes unchanged; a self-signup account unchanged; "private": true unchanged.
const NULL_OWNER_STAFF = process.env.APP_NULL_OWNER_STAFF === '1'
// ACCESS DEFAULT DENY (kits3 10-30, Master P1, factory T52 + V2_PROBE 6e381d64: member B deleted member A's task, 204): when an access object EXISTS but omits a verb, that verb used
// to be open to every signed-in role (no rule = no check). APP_ACCESS_DEFAULT_DENY (default ON; '0' = the old behaviour): a missing delete / update is admin-only, a missing create
// follows update's list (else admin); a missing read / list is admin-only on a resource that holds personal data or is private, and stays as today on a non-personal catalogue
// (a shop whose access names only its write verbs must still show its products). Listed verbs are unchanged; no access object at all keeps the SAFE SIGNUP default below.
const ACCESS_DEFAULT_DENY = process.env.APP_ACCESS_DEFAULT_DENY !== '0'
const missingVerbWho = (r, verb) => (verb === 'create' ? (r.access.update ?? ['admin']) : (verb === 'read' || verb === 'list') ? ((r.private || hasPersonalData(r)) ? ['admin'] : null) : ['admin'])
const SELF_ROLES = new Set(ROLES && DEFAULT_ROLE ? [DEFAULT_ROLE] : []) // the roles a person can get WITHOUT an admin
const allRowsOf = (r) => (r.all_rows == null ? [] : Array.isArray(r.all_rows) ? r.all_rows : [r.all_rows])
const SAFE_DEFAULT_ACCESS = process.env.APP_SAFE_DEFAULT_ACCESS === '1' // default off; =0/unset = today. P0 row 1016 part 2 (kits3): with default_role SET, a resource with no access rule let ANY signed-in user create/update/delete
const SAFE_DEFAULT = ROLES && ((SAFE_SIGNUP && !AUTH.default_role) || SAFE_DEFAULT_ACCESS) // the implied access below applies when the builder did not choose the default role itself, or (APP_SAFE_DEFAULT_ACCESS) always for a resource with no access rule
// a SHARED (not owner_scoped) resource: the default role may READ it only when it is plainly a CATALOGUE (its name says services / products / menu / items / categories / faq ...
// and it holds no email / phone / address / birth date / person-name field); anything else -- customers, bookings, enquiries, a table with only name + notes, or unsure --
// the default role may only ADD rows (book, enquire), never read them back (James AI 10-22: create-only whenever unsure; a catalogue needs a positive sign)
const PERSONAL = /(^|_)(e?mail|phone|tel|mobile|cell|address|street|postcode|zip|dob|birth|birthday|ssn|passport)(_|$)|(first|last|full|customer|client|guest|patient|contact|member)_?name/
const CATALOGUE = /^(services?|products?|menus?|menu_items?|items?|categor(y|ies)|faqs?|plans?|packages?|prices?|pricing|tags?|locations?|rooms?|classes|courses?|events?|posts?|articles?|pages?)$/
// k46c PERSONAL DATA (Master 10-28, distinct from catalogue()'s NAME-based allowlist -- a "holidays"-style resource is neither catalogue-named nor
// personal, and must stay open signed out, which a bare !catalogue(r) check would have wrongly blocked): a resource whose name reads as an
// account/people table (profiles, users, members, customers...) or whose fields carry an email/phone/address/personal-name shape.
const PERSONAL_NAME = /^(profiles?|users?|accounts?|members?|customers?|clients?|patients?|contacts?|subscribers?|leads?|students?|employees?|staff)$/
const catalogue = (r) => CATALOGUE.test(r.name) && !(r.fields || []).some((f) => f.type === 'email' || PERSONAL.test(f.name))
const hasPersonalData = (r) => PERSONAL_NAME.test(r.name) || (r.fields || []).some((f) => f.type === 'email' || PERSONAL.test(f.name))
const PUBLISHED = !IS_PREVIEW // fail closed: not positively a preview = published (no first-account admin, no demo login)
// v2b ADMIN = THE BUILDER, NEVER THE FIRST STRANGER (harness2 11-20, LIVE_DEGRADED row 93, harness5 14:51 Quill cb42dc14: a visitor who opened the PREVIEW link and signed up
// first became its admin). APP_OWNER_EMAIL (set by the platform on the preview backend = the project owner's email): when set, ONLY that email gets the preview's admin seat
// (at sign-up, and in the boot repair below); every other sign-up gets the default role. Unset = the old rule (first preview account), so this runtime can ship before the
// platform passes the email without taking the builder's admin away. Published is unchanged (admin only through the owner's claim link).
const OWNER_EMAIL = String(setting('APP_OWNER_EMAIL') || '').trim().toLowerCase()
const previewAdminFor = (email) => !OWNER_EMAIL || String(email || '').trim().toLowerCase() === OWNER_EMAIL
const VERBS = ['list', 'read', 'create', 'update', 'delete']
const ROLE_FIELD = /^(role|roles|[a-z0-9_]*_role)$/ // with auth.roles on only: with roles off a job-title "role" stays (staff kits use it)
const AUTHZ_FIELD = /^(is_admin|admin|permissions?|privileges?|scopes?)$/ // EVERY app (James AI 10-21): never a job title; page-side authorization is the escalation
if (ROLES) {
  if (!ROLES.every((x) => IDENT_ROLE(x)) || new Set(ROLES).size !== ROLES.length) throw new Error('api.json: auth.roles must be distinct lowercase names')
  if (!ROLES.includes('admin')) throw new Error('api.json: auth.roles must include "admin"')
  if (!ROLES.includes(DEFAULT_ROLE) || DEFAULT_ROLE === 'admin') throw new Error('api.json: auth.default_role must be one of auth.roles and not "admin"')
}
function IDENT_ROLE (x) { return typeof x === 'string' && /^[a-z][a-z0-9_]{0,30}$/.test(x) && x !== 'owner' && x !== 'any' }
const COOKIE = 'jtao_sid'
const SESSION_DAYS = 14
const MAX_BODY = 1_000_000
const IDENT = /^[a-z_][a-z0-9_]{0,62}$/
const RESERVED = new Set(['id', 'created_at', 'updated_at', 'owner_id'])
const SEED_IMG_PATH = /^\/?(?:[\w-]+\/)*[\w-][\w.-]*\.(?:webp|jpe?g|png|avif|gif|svg)$/i // SEED TOLERANCE: a same-origin image path in a sample row (no scheme, no '..', no '//')
const DATE = /^\d{4}-\d{2}-\d{2}$/
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const TYPES = new Set(['string', 'text', 'email', 'url', 'int', 'number', 'bool', 'date', 'datetime', 'enum', 'ref', 'money', 'image_url'])

// ---- the manifest is checked before anything touches the database: names become SQL identifiers ----
// A resource key this runtime does not know is IGNORED (a build must keep starting) but listed in /api/health manifest_warnings, so a check can see a rule that is not enforced.
const RESOURCE_KEYS = new Set(['name', 'path', 'label', 'label_one', 'label_many', 'icon', 'description', 'fields', 'seed', 'owner_scoped', 'access', 'list', 'calendar', 'rules', 'computed', 'assignee', 'public', 'all_rows', 'private', 'scope', 'expose_owner'])
const MANIFEST_WARNINGS = []
for (const r of RES) {
  if (!IDENT.test(r.name || '') || ['users', 'sessions', '_migrations'].includes(r.name)) throw new Error(`api.json: bad resource name ${JSON.stringify(r.name)}`)
  r.path = r.path || `/api/${r.name}`
  if (!/^\/api\/[a-z0-9_-]+$/.test(r.path) || r.path.startsWith('/api/auth') || r.path === '/api/health' || r.path === '/api/_meta') throw new Error(`api.json: bad path ${r.path}`)
  if (r.public != null && typeof r.public !== 'boolean') throw new Error(`api.json: ${r.name}.public must be true or false`)
  for (const k of Object.keys(r)) if (!RESOURCE_KEYS.has(k)) MANIFEST_WARNINGS.push(`${r.name}.${k}: not a key this runtime knows (ignored)`)
  if (PARENT_SCOPE && r.scope != null) { const m = typeof r.scope === 'string' ? PARENT_SCOPE_RX.exec(r.scope) : null; const pf = m && (r.fields || []).find((x) => x.name === m[1] && x.type === 'ref'); if (!pf || !RES.some((x) => x.name === pf.ref) || pf.ref === r.name) throw new Error(`api.json: ${r.name}.scope must be "parent:<a ref field of this resource>" naming another resource`) }
  if (EXPOSE_OWNER && r.expose_owner != null && !(Array.isArray(r.expose_owner) && r.expose_owner.length && r.expose_owner.every((x) => typeof x === 'string' && ROLES?.includes(x)))) throw new Error(`api.json: ${r.name}.expose_owner must be a list of roles from auth.roles`)
  if (r.all_rows != null && !allRowsOf(r).every((x) => ROLES?.includes(x))) MANIFEST_WARNINGS.push(`${r.name}.all_rows: names a role the app does not have (ignored)`) // OWNER ROWS
  for (const f of r.fields || []) {
    if (!IDENT.test(f.name || '') || RESERVED.has(f.name)) throw new Error(`api.json: ${r.name}: bad field name ${JSON.stringify(f.name)}`)
    if (!TYPES.has(f.type)) throw new Error(`api.json: ${r.name}.${f.name}: unknown type ${f.type}`)
    if (f.type === 'ref' && !RES.some((x) => x.name === f.ref)) throw new Error(`api.json: ${r.name}.${f.name}: ref to unknown resource ${f.ref}`)
    if (f.type === 'enum' && !(Array.isArray(f.values) && f.values.length)) throw new Error(`api.json: ${r.name}.${f.name}: enum needs values`)
    if (AUTHZ_FIELD.test(f.name) || (EXPLICIT_ROLES && ROLE_FIELD.test(f.name))) throw new Error(`api.json: ${r.name}.${f.name}: who may do what is set by sign-in (auth.roles), not a field`)
  }
  if (r.calendar != null) { // CALENDAR FEED (Master 10-21): {start, end?, title, location?, description?} = field names; start/end are date or datetime
    const c = r.calendar; const fld = (n) => (r.fields || []).find((f) => f.name === n)
    if (!c || typeof c !== 'object' || !['date', 'datetime'].includes(fld(c.start)?.type)) throw new Error(`api.json: ${r.name}.calendar.start must name a date or datetime field`)
    if (c.end != null && !['date', 'datetime'].includes(fld(c.end)?.type)) throw new Error(`api.json: ${r.name}.calendar.end must name a date or datetime field`)
    for (const k of ['title', 'location', 'description']) if ((k === 'title' || c[k] != null) && !fld(c[k])) throw new Error(`api.json: ${r.name}.calendar.${k} must name a field`)
  }
  if (r.access != null) {
    if (!EXPLICIT_ROLES) throw new Error(`api.json: ${r.name}.access needs auth.roles`)
    for (const [verb, who] of Object.entries(r.access)) {
      if (!VERBS.includes(verb)) throw new Error(`api.json: ${r.name}.access: unknown verb ${verb}`)
      const list = Array.isArray(who) ? who : [who]
      if (list.includes('public') && verb !== 'create') throw new Error(`api.json: ${r.name}.access.${verb}: "public" is only a create right (a signed-out visitor never lists, reads, changes or deletes rows)`) // k87d
      if (!list.length || !list.every((x) => x === 'any' || x === 'owner' || x === 'assignee' || x === 'public' || ROLES.includes(x))) throw new Error(`api.json: ${r.name}.access.${verb}: unknown role`)
      if (list.includes('owner') && !r.owner_scoped) throw new Error(`api.json: ${r.name}.access.${verb}: "owner" needs owner_scoped`)
      if (list.includes('assignee') && (!r.assignee || verb === 'create')) throw new Error(`api.json: ${r.name}.access.${verb}: "assignee" needs ${r.name}.assignee and is not a create right`)
    }
  }
}
const byName = Object.fromEntries(RES.map((r) => [r.name, r]))
// k87d PUBLIC SUBMIT (Master 10-28; cod-50's 20a71251 shop: the contact form's POST /api/messages answered 401 to every signed-out visitor -- with auth.required
// no signed-out create was possible at all, and the model's own public handler in routes.js never ran: resource routes answer first). access.create may hold
// "public": a signed-out visitor may CREATE a row (owner_id null; list / read / update / delete never public -- refused at start), a signed-in person may too
// (public is wider than "any"). Signed-out creates: same-site only, 20 per hour per client address (APP_CLIENT_IP_HEADER) and 300 per hour per resource, and a
// filled "website" field (the honeypot; when the resource has no such field) answers 201 with nothing stored. The answer is { id, item: { id } } only (D958: the row is also at the top level).
// THE KILL SWITCH (Master 10-28): APP_PUBLIC_CREATE=off (the platform's env / secret; unset = on) makes "public" act as "any" -- signed-out submissions 401 again,
// signed-in ones as before -- with no rebuild of the app.
const PUBLIC_CREATE_ON = String(setting('APP_PUBLIC_CREATE') || 'on').trim().toLowerCase() !== 'off'
const publicCreate = (r) => PUBLIC_CREATE_ON && (Array.isArray(r.access?.create) ? r.access.create : [r.access?.create]).includes('public')
const PUB_HONEYPOT = 'website'
// ---- v1g TRACK B (biz tester salon 10-22: "a stylist sees their own schedule", "a booking lasts as long as its service", staff login emails readable by customers) ----
//   resource.computed = {"<datetime field>": {"from": "<datetime field>", "plus_minutes": "<int field>" | "<ref field>.<int field of that resource>"}}
//     the SERVER writes it on every create / update (a client's value is ignored), so no_overlap / window rules check the real end
//   resource.assignee = {"field": "<ref field>", "email": "<email field of the referenced resource>"}; "assignee" in an access list (never create) = only the rows whose
//     ref points at a row carrying the signed-in user's email (a stylist's own bookings) -- ONLY for an account the owner promoted (role != the self-signup default:
//     the runtime does not verify email ownership); with "owner" too = own OR assigned rows
//   field.visible_to = [roles | "owner" | "assignee"]: nobody else ever gets that field (list, read, write answers, the calendar) or can search / filter / sort by it
const MINUTES_TYPES = ['int', 'number']
for (const r of RES) {
  const fld = (n) => (r.fields || []).find((f) => f.name === n)
  if (r.computed != null) {
    if (typeof r.computed !== 'object' || Array.isArray(r.computed)) throw new Error(`api.json: ${r.name}.computed must be an object`)
    for (const [k, c] of Object.entries(r.computed)) {
      if (fld(k)?.type !== 'datetime' || !c || fld(c.from)?.type !== 'datetime' || c.from === k) throw new Error(`api.json: ${r.name}.computed.${k} must be a datetime field computed "from" another datetime field`)
      const pm = String(c.plus_minutes || ''); const [a, b] = pm.split('.')
      const ok = b == null ? MINUTES_TYPES.includes(fld(a)?.type) : fld(a)?.type === 'ref' && MINUTES_TYPES.includes(byName[fld(a).ref]?.fields?.find((f) => f.name === b)?.type)
      if (!ok || pm.split('.').length > 2) throw new Error(`api.json: ${r.name}.computed.${k}.plus_minutes must name a whole-number field, or <ref field>.<number field>`)
    }
  }
  if (r.assignee != null) {
    const a = r.assignee; const rf = fld(a?.field)
    if (!EXPLICIT_ROLES || rf?.type !== 'ref' || byName[rf.ref]?.fields?.find((f) => f.name === a.email)?.type !== 'email') throw new Error(`api.json: ${r.name}.assignee needs auth.roles, a ref "field" and the referenced resource's "email" field`)
  }
  for (const f of r.fields || []) {
    if (f.visible_to == null) continue
    const list = Array.isArray(f.visible_to) ? f.visible_to : [f.visible_to]
    if (!EXPLICIT_ROLES || !list.length || !list.every((x) => (x === 'owner' && r.owner_scoped) || (x === 'assignee' && r.assignee) || ROLES.includes(x))) throw new Error(`api.json: ${r.name}.${f.name}.visible_to must list roles (or "owner" / "assignee" when the resource has them)`)
    if (r.calendar && ['title', 'location', 'description'].some((k) => r.calendar[k] === f.name)) throw new Error(`api.json: ${r.name}.calendar cannot show ${f.name} (it has visible_to)`)
  }
}
// ---- WRITE RULES (B11 10-22: the server accepted overlapping, past and 3 a.m. bookings; the only guard was in the page): resource.rules, enforced on EVERY create / update
// through the runtime's routes, check + write in ONE BEGIN IMMEDIATE transaction. A bad rule stops the app at start (caught in the preview, never in production).
//   {type:'no_overlap', start, end, scope?:[field|'owner'], ignore_when?:{field:[values]}, message?}  -> 409 overlap
//   {type:'window', field, end?, days?:'mon-sat'|['mon',...], hours:'09:00-18:00', tz?:'Europe/London', message?} -> 422 outside_hours (start and end on one local day inside)
//   {type:'future', field, grace_min?:5, message?}                                   -> 422 in_the_past (create; an update only when the field changes)
//   {type:'unique', fields:[...], scope?:['owner'], message?}                        -> 409 duplicate (an owner_scoped table without scope: per owner)
//   {type:'order', before, after, message?}                                          -> 422 end_before_start
const DAY = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/
function ruleDays (d) {
  if (d == null) return new Set(DAY)
  const list = Array.isArray(d) ? d : String(d).toLowerCase().split(',').flatMap((part) => { const m = /^\s*([a-z]{3})\s*-\s*([a-z]{3})\s*$/.exec(part); if (!m) return [part.trim()]; const a = DAY.indexOf(m[1]), b = DAY.indexOf(m[2]); if (a < 0 || b < 0) return ['?']; const out = []; for (let i = a; ; i = (i + 1) % 7) { out.push(DAY[i]); if (i === b) break } return out })
  if (!list.length || !list.every((x) => DAY.includes(String(x).toLowerCase()))) return null
  return new Set(list.map((x) => String(x).toLowerCase()))
}
for (const r of RES) {
  if (r.rules == null) continue
  if (!Array.isArray(r.rules) || r.rules.length > 20) throw new Error(`api.json: ${r.name}.rules must be a list (at most 20)`)
  const field = (n, kinds) => { const f = (r.fields || []).find((x) => x.name === n); return Boolean(f) && (!kinds || kinds.includes(f.type)) }
  const TIME = ['date', 'datetime']
  for (const [i, x] of r.rules.entries()) {
    const at = `api.json: ${r.name}.rules[${i}]`
    if (!x || typeof x !== 'object') throw new Error(`${at}: must be an object`)
    if (x.message != null && (typeof x.message !== 'string' || x.message.length > 200)) throw new Error(`${at}: message must be text (at most 200)`)
    if (x.type === 'no_overlap') {
      if (!field(x.start, TIME) || !field(x.end, TIME)) throw new Error(`${at}: no_overlap needs start and end date/datetime fields`)
      for (const s of x.scope || []) if (!(s === 'owner' ? r.owner_scoped : field(s))) throw new Error(`${at}: scope ${s} is not a field${s === 'owner' ? ' (needs owner_scoped)' : ''}`)
      for (const [k, v] of Object.entries(x.ignore_when || {})) if (!field(k) || !Array.isArray(v)) throw new Error(`${at}: ignore_when.${k}`)
    } else if (x.type === 'window') {
      if (!field(x.field, ['datetime']) || (x.end != null && !field(x.end, ['datetime']))) throw new Error(`${at}: window needs datetime fields`)
      const m = /^(\d\d:\d\d)-(\d\d:\d\d)$/.exec(String(x.hours || '')); if (!m || !HHMM.test(m[1]) || !HHMM.test(m[2]) || m[1] >= m[2]) throw new Error(`${at}: hours must be "HH:MM-HH:MM"`)
      if (!ruleDays(x.days)) throw new Error(`${at}: days must be like "mon-sat" or ["mon","tue"]`)
      try { new Intl.DateTimeFormat('en-GB', { timeZone: x.tz || 'UTC' }) } catch { throw new Error(`${at}: unknown tz ${x.tz}`) }
    } else if (x.type === 'future') { if (!field(x.field, TIME) || (x.grace_min != null && !(Number.isFinite(x.grace_min) && x.grace_min >= 0))) throw new Error(`${at}: future needs a date/datetime field`) }
    else if (x.type === 'unique') { if (!Array.isArray(x.fields) || !x.fields.length || !x.fields.every((n) => field(n))) throw new Error(`${at}: unique needs fields`); for (const s of x.scope || []) if (s !== 'owner' || !r.owner_scoped) throw new Error(`${at}: unique scope may only be "owner" (needs owner_scoped)`) }
    else if (x.type === 'order') { if (!field(x.before, TIME) || !field(x.after, TIME)) throw new Error(`${at}: order needs two date/datetime fields`) }
    else throw new Error(`${at}: unknown rule type ${JSON.stringify(x.type)}`)
  }
}
function localParts (iso, tz) { // -> {day:'mon', hm:'09:30', date:'2026-10-22'} in the rule's time zone
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz || 'UTC', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]))
  return { day: String(p.weekday).slice(0, 3).toLowerCase(), hm: `${p.hour}:${p.minute}`, date: `${p.year}-${p.month}-${p.day}` }
}
/** the rules of r against the row as it WILL be (before = the stored row on an update): null, or {status, code, message, field} */
// pg: a rule is checked against EVERY row (another customer's booking blocks the slot), so its reads run as the runtime (app.sys), never as the caller (RLS would hide them)
async function breaksRule (r, row, before, ownerId, id) { return asSys(() => breaksRuleAll(r, row, before, ownerId, id)) }
async function breaksRuleAll (r, row, before, ownerId, id) {
  const T = q(r.name)
  for (const x of r.rules || []) {
    const say = (status, code, message, field) => ({ status, code, message: x.message || message, field })
    const changed = (f) => !before || before[f] !== row[f]
    if (x.type === 'order') { if (row[x.before] != null && row[x.after] != null && !(String(row[x.after]) > String(row[x.before]))) return say(422, 'end_before_start', `${label(r.fields.find((f) => f.name === x.after))} must be after ${label(r.fields.find((f) => f.name === x.before))}`, x.after) }
    else if (x.type === 'future') { const v = row[x.field]; if (v != null && changed(x.field)) { const t = Date.parse(v.length === 10 ? `${v}T23:59:59Z` : v); if (!Number.isFinite(t)) return say(422, 'bad_time', 'That is not a valid date and time', x.field); if (t < Date.now() - (x.grace_min ?? 5) * 60_000) return say(422, 'in_the_past', 'That time is in the past', x.field) } }
    else if (x.type === 'window') {
      const s = row[x.field], e = x.end ? row[x.end] : null; if (s == null || (!changed(x.field) && !(x.end && changed(x.end)))) continue
      if (!Number.isFinite(Date.parse(s)) || (e != null && !Number.isFinite(Date.parse(e)))) return say(422, 'bad_time', 'That is not a valid date and time', x.field)
      const [open, close] = x.hours.split('-'); const days = ruleDays(x.days); const a = localParts(s, x.tz); const b = e != null ? localParts(e, x.tz) : null
      const ok = days.has(a.day) && a.hm >= open && a.hm < close && (!b || (b.date === a.date && b.hm > open && b.hm <= close))
      if (!ok) return say(422, 'outside_hours', `That time is outside opening hours (${Array.isArray(x.days) ? x.days.join(', ') : x.days || 'every day'} ${x.hours}${x.tz ? `, ${x.tz}` : ''})`, x.field)
    } else if (x.type === 'no_overlap') {
      const s = row[x.start], e = row[x.end]; if (s == null || e == null) continue
      if (!Number.isFinite(Date.parse(s)) || !Number.isFinite(Date.parse(e))) return say(422, 'bad_time', 'That is not a valid date and time', x.start)
      if (Object.entries(x.ignore_when || {}).some(([k, v]) => v.includes(row[k]))) continue
      const where = [`${q(x.start)} < ?`, `${q(x.end)} > ?`], args = [e, s]
      for (const sc of x.scope || []) { if (sc === 'owner') { where.push(`owner_id ${IS} ?`); args.push(ownerId ?? null) } else { where.push(`${q(sc)} ${IS} ?`); args.push(row[sc] ?? null) } }
      for (const [k, v] of Object.entries(x.ignore_when || {})) { where.push(`(${q(k)} IS NULL OR ${q(k)} NOT IN (${v.map(() => '?').join(', ')}))`); args.push(...v) }
      if (id != null) { where.push('id != ?'); args.push(id) }
      if (await store.get(`SELECT 1 FROM ${T} WHERE ${where.join(' AND ')} LIMIT 1`, args)) return say(409, 'overlap', `That time overlaps another ${r.label_one || r.name}`, x.start)
    } else if (x.type === 'unique') {
      if (x.fields.some((f) => row[f] == null)) continue
      const where = x.fields.map((f) => `${q(f)} = ?`), args = x.fields.map((f) => row[f])
      if ((x.scope || []).includes('owner') || (r.owner_scoped && x.scope == null)) { where.push(`owner_id ${IS} ?`); args.push(ownerId ?? null) } // on an owner_scoped table: unique per owner (James AI 10-22: a table-wide 409 tells a stranger which emails are customers)
      if (id != null) { where.push('id != ?'); args.push(id) }
      if (await store.get(`SELECT 1 FROM ${T} WHERE ${where.join(' AND ')} LIMIT 1`, args)) return say(409, 'duplicate', `${x.fields.map((n) => label(r.fields.find((f) => f.name === n))).join(' + ')} is already used`, x.fields[0])
    }
  }
  return null
}
const inTxn = (fn) => store.tx(fn) // v2: BEGIN IMMEDIATE / COMMIT, ROLLBACK on a throw (the store's tx)
const q = (s) => `"${s}"` // identifiers are IDENT-checked above
const sqlType = (f) => ['int', 'money', 'ref', 'bool'].includes(f.type) ? 'INTEGER' : f.type === 'number' ? 'REAL' : 'TEXT'
const label = (f) => f.label || f.name
const now = () => new Date().toISOString()

// ---- the database ----
// v2 THE STORE: the one async interface every runtime read / write goes through (a later step adds a Postgres store with the same shape).
//   get(sql, params) -> row | undefined; all -> rows; run -> { changes, lastId }; exec(sql) -> undefined (several statements); tx(async (t) => ..., mode?) -> fn's value
// tx = BEGIN IMMEDIATE (mode 'DEFERRED' = plain BEGIN) ... COMMIT, ROLLBACK + rethrow on a throw. A tx opened inside a tx (same async context) reuses the open one.
// While a tx is open, a store call from OUTSIDE it (another request) waits until it ends, so v1's guarantee holds: a transaction's statements are never mixed with another
// request's (v1 got that for free -- nothing yielded inside a transaction). Only the raw db handed to routes.js bypasses this, as it always could.
function sqliteStore (sdb) {
  const inside = new AsyncLocalStorage() // set while running a tx's fn
  let open = null // a promise that settles when the open tx ends
  const wait = async () => { if (inside.getStore()) return; while (open) await open }
  const s = {
    async get (sql, params = []) { await wait(); return sdb.prepare(sql).get(...params) },
    async all (sql, params = []) { await wait(); return sdb.prepare(sql).all(...params) },
    async run (sql, params = []) { await wait(); const r = sdb.prepare(sql).run(...params); return { changes: Number(r.changes), lastId: r.lastInsertRowid == null ? null : Number(r.lastInsertRowid) } },
    async exec (sql) { await wait(); sdb.exec(sql) },
    async healthy () { try { return Boolean(sdb.prepare('SELECT 1 AS ok').get()?.ok) } catch { return false } }, // synchronous, in-process: no pool, no network, no RLS setup needed
    async tx (fn, mode = 'IMMEDIATE') {
      if (inside.getStore()) return await fn(s)
      while (open) await open
      let done; open = new Promise((r) => { done = r })
      try {
        sdb.exec(mode === 'DEFERRED' ? 'BEGIN' : 'BEGIN IMMEDIATE')
        try { const v = await inside.run(true, () => fn(s)); sdb.exec('COMMIT'); return v } catch (e) { try { sdb.exec('ROLLBACK') } catch {} throw e }
      } finally { open = null; done() }
    }
  }
  return s
}
// D147 step 2b THE POSTGRES STORE (APP_PG_URL set = Postgres; unset = SQLite, today): the same five calls over Postgres (Supabase through the pooler, or PGlite in
// tests: APP_PG_URL=pglite:<dir>). The app's schema + role + row-level security come from pgstore/schema.mjs pgPlan (the worker's setup step, as the owner);
// the runtime never runs DDL there. EVERY statement runs in a transaction as APP_PG_ROLE, search_path = APP_PG_SCHEMA, with the request's claims: the runtime's
// own auth / boot path = app.sys; a resource route or routes.js = the signed-in person (app.user_id + app.role), so the DATABASE refuses what access does not allow.
const PG_URL = setting('APP_PG_URL') || ''
const PG = Boolean(PG_URL)
const WHO = new AsyncLocalStorage() // the request's claims for the pg store; none = the runtime's own path (sys)
const SESS_CACHE = new Map() // pg: sid -> { s, at } for 3 s (a request's session lookup is a round trip to the pooler); ANY write to sessions / users clears it
const SESS_TTL_MS = 3000
const asSys = (fn) => WHO.run({ sys: true }, fn)
const asPerson = (u, fn) => WHO.run({ sys: false, userId: u?.id ?? null, role: (ROLES && u?.role) || '', email: u?.email || '' }, fn)
const NO_ID = new Set(['_boot', '_setup_used', '_auth_tokens', '_migrations', 'sessions']) // tables without a numeric id: an INSERT gets no RETURNING id
async function pgStore (url) {
  const req = createRequire(join(setting('APP_PG_LIB') || ROOT, 'noop.js')) // where the driver is installed (the image's node_modules)
  const role = setting('APP_PG_ROLE'), schema = setting('APP_PG_SCHEMA')
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role || '') || !/^[a-z_][a-z0-9_]{0,62}$/.test(schema || '')) throw new Error('APP_PG_ROLE and APP_PG_SCHEMA must be set (the app\'s role + schema from the setup step)')
  let driver, healthDriver = null, persist = null
  if (url.startsWith('pglite-file:')) { // the QA preview's store: ONE file in the workspace (a gzip of the data dir, like data.db), loaded into memory, written back after changes
    const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href); const file = resolve(ROOT, url.slice(12))
    if (!file.startsWith(ROOT + sep)) throw new Error('APP_PG_URL pglite-file: must be inside the project')
    driver = existsSync(file) ? new PGlite({ loadDataDir: new Blob([readFileSync(file)]) }) : new PGlite()
    let timer = null, busy = null
    const flush = async () => { timer = null; const b = Buffer.from(await (await driver.dumpDataDir('gzip')).arrayBuffer()); writeFileSync(file + '.tmp', b); renameSync(file + '.tmp', file) }
    persist = () => { if (!timer) timer = setTimeout(() => { busy = flush().catch((e) => console.error(`pglite persist: ${e.message}`)) }, 400) }
    const stop = async () => { try { if (timer) { clearTimeout(timer); await flush() } else if (busy) await busy } catch (e) { console.error(`pglite persist: ${e.message}`) } process.exit(0) }
    process.once('SIGTERM', stop); process.once('SIGINT', stop)
  } else if (url.startsWith('pglite:')) { const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href); driver = new PGlite(url.slice(7) || undefined) }
  else { // Supabase through its IPv4 pooler (transaction mode, port 6543: SET LOCAL lives inside each transaction); APP_PG_CA = the CA file to verify the server with (Supabase's root CA)
    const pg = req('pg'); pg.types.setTypeParser(20, (v) => (v == null ? v : Number(v))); pg.types.setTypeParser(1700, (v) => (v == null ? v : Number(v)))
    const pem = setting('APP_PG_CA_PEM'), caf = setting('APP_PG_CA'); const ca = pem && pem.includes('BEGIN CERTIFICATE') ? pem : caf ? readFileSync(caf, 'utf8') : null // a published app gets the CA inline (its host has no CA file)
    const sslOpt = ca ? { ssl: { ca, rejectUnauthorized: true } } : {}
    driver = new pg.Pool({ connectionString: url, max: Number(setting('APP_PG_POOL') || 4), ...sslOpt })
    healthDriver = new pg.Pool({ connectionString: url, max: 1, ...sslOpt }) // k46 THE HEALTH CHECK NEVER WAITS BEHIND THE APP'S OWN TRAFFIC: its own single dedicated connection, a plain SELECT 1, no RLS/claims setup (a health check reads no user data)
  }
  const lit = (v) => `'${String(v).replace(/'/g, "''")}'`
  const opening = (w) => [`SET LOCAL ROLE "${role}"`, `SET LOCAL search_path TO "${schema}"`, `SELECT set_config('app.user_id', ${lit(w.userId == null ? '' : String(Number(w.userId)))}, true), set_config('app.role', ${lit(String(w.role || '').replace(/[^a-z0-9_]/gi, '').slice(0, 31))}, true), set_config('app.sys', ${lit(w.sys ? '1' : '')}, true), set_config('app.email', ${lit(String(w.email || '').slice(0, 254))}, true)`]
  const toDollar = (sql) => { let out = '', n = 0, i = 0; const t = String(sql); while (i < t.length) { const ch = t[i]; if (ch === "'" || ch === '"') { let j = i + 1; while (j < t.length) { if (t[j] === ch) { if (t[j + 1] === ch) { j += 2; continue } break } j++ } out += t.slice(i, j + 1); i = j + 1; continue } if (ch === '?') { out += `$${++n}`; i++; continue } out += ch; i++ } return out }
  const insertTable = (sql) => (/^\s*insert\s+into\s+"?([a-z_][a-z0-9_]*)"?/i.exec(sql) || [])[1]
  const cook = (sql) => toDollar(sql)
  const insertCols = (sql) => { const m = /^\s*insert\s+into\s+"?[a-z_][a-z0-9_]*"?\s*\(([^)]*)\)/i.exec(sql); return m ? m[1].split(',').map((c) => c.trim().replace(/"/g, '').toLowerCase()) : [] } // LD 212: an INSERT that names its own id column made its id itself (an app's TEXT uuid): there is no sequence value to read
  const wantsId = (sql) => { const tb = insertTable(sql); return Boolean(tb && !NO_ID.has(tb) && !/\breturning\b/i.test(sql) && !(PG_SAFE_LASTID && insertCols(sql).includes('id'))) } // the new id comes from lastval(): INSERT ... RETURNING is held to the SELECT policy (a staff member may write a row it cannot read)
  const open = async (fn, lock, writes = true) => { try { return await openTx(fn, lock, !writes) } finally { if (writes) persist?.() } } // pglite-file: a finished write is dumped (debounced)
  const openTx = async (fn, lock, readOnly = false) => { // one transaction: the role, the path, the claims, then fn(q)
    const w = WHO.getStore() || { sys: true }
    const head = opening(w).concat(lock ? ['SELECT pg_advisory_xact_lock(hashtext(current_schema()))'] : []).join(';\n') // ONE round trip opens the transaction's identity (latency: a request is ~2 transactions)
    if (typeof driver.transaction === 'function') return driver.transaction(async (tx) => { await tx.exec(head); return fn((sql, params) => tx.query(sql, params), (sql) => tx.exec(sql)) })
    const c = await driver.connect()
    let held = true
    try {
      await c.query(`BEGIN${readOnly ? ' READ ONLY' : ''};\n${head}`) /* the simple protocol: several statements, one round trip */; const v = await fn((sql, params) => c.query(sql, params), (sql) => c.query(sql))
      if (readOnly) { held = false; c.query('COMMIT').catch(() => {}).finally(() => c.release()); return v } // a read-only statement's answer does not wait for its COMMIT (one round trip less per read)
      await c.query('COMMIT'); return v
    } catch (e) { try { await c.query('ROLLBACK') } catch {} throw e } finally { if (held) c.release() }
  }
  const inTx = new AsyncLocalStorage() // the open tx's { q, x } (a nested tx reuses it)
  const calls = (q, x) => ({
    async get (sql, params = []) { return (await q(cook(sql), params)).rows[0] },
    async all (sql, params = []) { return (await q(cook(sql), params)).rows },
    async run (sql, params = []) { if (/\b(?:sessions|users)\b/i.test(sql)) SESS_CACHE.clear(); const r = await q(cook(sql), params); const changes = Number(r.affectedRows ?? r.rowCount ?? 0); let lastId = null; if (wantsId(sql) && changes > 0) { if (PG_SAFE_LASTID) { const v = (await q("SELECT CASE WHEN pg_get_serial_sequence($1, 'id') IS NULL THEN NULL ELSE currval(pg_get_serial_sequence($1, 'id')) END AS id", [insertTable(sql)])).rows[0]?.id; lastId = v == null ? null : Number(v) } else lastId = Number((await q('SELECT lastval() AS id', [])).rows[0].id) } return { changes, lastId } }, // LD 212: lastval() is the CONNECTION's last sequence (another table's id on a reused connection, Postgres 55000 on a fresh one = the route 500s though the row was written): read THIS table's own id sequence, only when it has one (CASE: currval never runs without it)
    async exec (sql) { if (/\b(?:sessions|users)\b/i.test(sql)) SESS_CACHE.clear(); await x(sql) },
  })
  const claimsKey = (w) => `${w.sys ? 1 : 0}|${w.userId ?? ''}|${w.role || ''}|${w.email || ''}`
  const one = (name) => async (...a) => {
    const t = inTx.getStore(); if (!t) return open((q, x) => calls(q, x)[name](...a), false, name === 'run' || name === 'exec' || !/^\s*select\b/i.test(String(a[0] || '')))
    const w = WHO.getStore() || { sys: true }; if (claimsKey(w) !== t.key) { await t.q(opening(w)[2], []); t.key = claimsKey(w) } // asSys inside a person's tx (a rule check): the claims switch for these statements
    return calls(t.q, t.x)[name](...a)
  }
  // k46 THE HEALTH CHECK, separated from the RLS/claims path entirely (Master 10-28: /api/health opened a full claims transaction -- BEGIN, SET LOCAL
  // ROLE, SET LOCAL search_path, SELECT set_config(...) -- then the real query, sharing the app's own small connection pool; "a request is ~2
  // transactions" of latency, inside the health check's own 2 s budget, so normal pool contention from real traffic timed it out on its own). A plain
  // SELECT 1 on healthDriver's single dedicated connection (PGlite: query the instance directly, no pool to contend with); a timeout or the dedicated
  // connection itself failing falls back to "still healthy" only if a real check succeeded in the last 5 s -- never longer, and never on the first check.
  const HEALTH_TIMEOUT_MS = Math.max(300, Math.min(5000, Number(setting('APP_HEALTH_TIMEOUT_MS')) || 1500))
  let lastHealthyAt = 0
  async function healthy () {
    const hd = healthDriver || driver
    try {
      const r = await Promise.race([
        hd.query('SELECT 1 AS ok', []),
        new Promise((_, reject) => setTimeout(() => reject(new Error('health_timeout')), HEALTH_TIMEOUT_MS)),
      ])
      const row = Array.isArray(r?.rows) ? r.rows[0] : r
      const ok = Boolean(row?.ok)
      if (ok) lastHealthyAt = Date.now()
      return ok
    } catch { return lastHealthyAt > 0 && Date.now() - lastHealthyAt < 5000 }
  }
  const s = {
    kind: 'pg', get: one('get'), all: one('all'), run: one('run'), exec: one('exec'), healthy,
    async tx (fn, mode = 'IMMEDIATE') { const t = inTx.getStore(); if (t) return await fn(s); const k = claimsKey(WHO.getStore() || { sys: true }); return open((q, x) => inTx.run({ q, x, key: k }, () => fn(s)), mode !== 'DEFERRED') } // IMMEDIATE = one writer per app at a time (BEGIN IMMEDIATE on SQLite), so a rule's check + write cannot interleave
  }
  return s
}
// routes.js on Postgres: db is the SAME async store (await db.get / all / run / exec / tx); the synchronous v1 calls name the fix instead of failing obscurely
const pgDb = (st) => ({ ...st, prepare () { throw new Error('This app runs on Postgres: use await db.get(sql, params) / db.all / db.run (async), not db.prepare') } })
const db = PG ? null : new DatabaseSync(process.env.DATABASE_PATH || join(HERE, 'data.db'))
const store = PG ? await pgStore(PG_URL) : sqliteStore(db)
const IS = PG ? 'IS NOT DISTINCT FROM' : 'IS' // a NULL-safe equality (SQLite's IS)
const LIKE = PG ? 'ILIKE' : 'LIKE' // SQLite's LIKE ignores case
if (!PG) {
await store.exec('PRAGMA journal_mode = DELETE; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;')
await store.exec(`CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT, pw_hash TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL);`)
{ const uc = new Set((await store.all('PRAGMA table_info(users)')).map((c) => c.name)) // ROLES: role + is_demo on users; an audit of role changes; used setup tokens
  if (!uc.has('role')) await store.exec('ALTER TABLE users ADD COLUMN role TEXT')
  if (!uc.has('is_demo')) await store.exec('ALTER TABLE users ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0')
  if (!uc.has('cal_key_hash')) await store.exec('ALTER TABLE users ADD COLUMN cal_key_hash TEXT') } // CALENDAR FEED: sha256 of the person's subscribe key (the key itself is shown once)
await store.exec(`CREATE TABLE IF NOT EXISTS _audit (id INTEGER PRIMARY KEY, at TEXT NOT NULL, actor_id INTEGER, target_id INTEGER, action TEXT NOT NULL, from_role TEXT, to_role TEXT);
CREATE TABLE IF NOT EXISTS _setup_used (hash TEXT PRIMARY KEY, used_at TEXT NOT NULL, user_id INTEGER);
CREATE TABLE IF NOT EXISTS _auth_tokens (hash TEXT PRIMARY KEY, kind TEXT NOT NULL, user_id INTEGER NOT NULL, expires_at TEXT NOT NULL, used_at TEXT);`) // v1i-C reset tokens (sha256 only)
for (const r of RES) {
  const cols = ['id INTEGER PRIMARY KEY', 'created_at TEXT NOT NULL', 'updated_at TEXT NOT NULL', ...(r.owner_scoped ? ['owner_id INTEGER REFERENCES users(id) ON DELETE CASCADE'] : [])]
  for (const f of r.fields || []) cols.push(`${q(f.name)} ${sqlType(f)}${f.type === 'ref' ? ` REFERENCES ${q(f.ref)}(id) ON DELETE RESTRICT` : ''}`)
  await store.exec(`CREATE TABLE IF NOT EXISTS ${q(r.name)} (${cols.join(', ')})`)
  const have = new Set((await store.all(`PRAGMA table_info(${q(r.name)})`)).map((c) => c.name))
  for (const f of r.fields || []) if (!have.has(f.name)) await store.exec(`ALTER TABLE ${q(r.name)} ADD COLUMN ${q(f.name)} ${sqlType(f)}`) // a field added to the manifest later
}
} // end of the SQLite-only DDL (on Postgres the setup step's pgPlan made the schema)
const migDir = join(HERE, 'migrations')
if (PG && existsSync(migDir) && readdirSync(migDir).some((x) => x.endsWith('.sql'))) MANIFEST_WARNINGS.push('backend/migrations/*.sql is SQLite SQL and does not run on Postgres: put the tables in api.json')
if (!PG && existsSync(migDir)) for (const m of readdirSync(migDir).filter((x) => x.endsWith('.sql')).sort()) {
  if (await store.get('SELECT 1 FROM _migrations WHERE name = ?', [m])) continue
  try { await store.tx(async (t) => { await t.exec(readFileSync(join(migDir, m), 'utf8')); await t.run('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)', [m, now()]) }, 'DEFERRED') } catch (e) { throw new Error(`migration ${m}: ${e.message}`) } // v2: BEGIN (deferred) as in v1
}

// ---- passwords: scrypt, a random salt per user; stored as scrypt$N$r$p$salt$hash ----
const SCRYPT = { N: 16384, r: 8, p: 1 }
function hashPassword (pw) { const salt = randomBytes(16); const h = scryptSync(String(pw), salt, 32, SCRYPT); return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${h.toString('base64')}` }
function checkPassword (pw, stored) {
  const [k, N, r, p, salt, h] = String(stored || '').split('$'); if (k !== 'scrypt') return false
  const want = Buffer.from(h, 'base64'); const got = scryptSync(String(pw), Buffer.from(salt, 'base64'), want.length, { N: Number(N), r: Number(r), p: Number(p) })
  return got.length === want.length && timingSafeEqual(got, want)
}

// ---- seed: the demo user, then each empty table's seed rows (owned by the demo user; "$ref:<resource>" = that resource's first row) ----
let demoId = null
if (SESSION && AUTH.demo?.email && AUTH.demo?.password) {
  const u = await store.get('SELECT id FROM users WHERE email = ?', [AUTH.demo.email])
  if (u) demoId = u.id
  else if (!PUBLISHED) demoId = Number((await store.run('INSERT INTO users (email, name, pw_hash, created_at, role, is_demo) VALUES (?, ?, ?, ?, ?, 1)', [AUTH.demo.email, AUTH.demo.name || 'Demo User', hashPassword(AUTH.demo.password), now(), DEFAULT_ROLE])).lastId) // published: the demo is never created
  if (demoId != null) await store.run('UPDATE users SET is_demo = 1 WHERE id = ?', [demoId])
}
if (ROLES) await store.run(`UPDATE users SET role = ? WHERE role IS NULL OR (is_demo = 1 AND role = 'admin') OR role NOT IN (${PG ? 'SELECT jsonb_array_elements_text(?::jsonb)' : 'SELECT value FROM json_each(?)'})`, [DEFAULT_ROLE, JSON.stringify(ROLES)]) // the demo is NEVER admin; unknown roles drop to the default
// v2 THE BUILDER KEEPS THE ADMIN SEAT (Master 10-27, integrator's pottery 2bc83f26): the owner signed up BEFORE roles existed, the line above gave every NULL role the
// default ("customer"), and nobody held admin. In the PREVIEW, when the roles name admin and no non-demo admin exists, the earliest non-demo account -- the first
// preview account, the builder's -- gets admin, as it would have at sign-up. Published: never (the owner's claim link only).
if (ROLES && !PUBLISHED && ROLES.includes('admin')) { const na = await store.get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND is_demo = 0"); if (!Number(na?.n)) { if (OWNER_EMAIL) await store.run("UPDATE users SET role = 'admin' WHERE is_demo = 0 AND lower(email) = ?", [OWNER_EMAIL]); else await store.run("UPDATE users SET role = 'admin' WHERE id = (SELECT MIN(id) FROM users WHERE is_demo = 0)") } }
if (PUBLISHED) await store.exec('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE is_demo = 1)') // published: demo sessions end
if (IMPLIED_ROLES && !PUBLISHED && demoId != null) await store.run("UPDATE users SET role = 'staff' WHERE id = ?", [demoId])
// v2 ONE DEMO ACCOUNT PER ROLE (Master 10-27, the booking app: no staff screen could be reached in the preview): in the PREVIEW of a roles app, every role except admin
// (the demo is NEVER admin -- the owner's own account is the admin view) gets its own demo login, demo+<role>@<the demo's domain>, the demo password, is_demo = 1.
// Published: never created; the published runtime refuses every is_demo login and session (as for the main demo). GET /api/_demo lists them (preview only).
const demoEmailFor = (role) => { const [u, d] = String(AUTH.demo?.email || '').split('@'); return `${u}+${role}@${d}`.toLowerCase() }
if (ROLES && !PUBLISHED && demoId != null && !IMPLIED_ROLES) for (const role of ROLES) {
  if (role === 'admin' || role === DEFAULT_ROLE || !/^[a-z0-9_-]{1,31}$/i.test(role)) continue
  const email = demoEmailFor(role); const u = await store.get('SELECT id FROM users WHERE email = ?', [email])
  if (!u) await store.run('INSERT INTO users (email, name, pw_hash, created_at, role, is_demo) VALUES (?, ?, ?, ?, ?, 1)', [email, `${AUTH.demo.name || 'Demo'} (${role})`, hashPassword(AUTH.demo.password), now(), role])
  else await store.run('UPDATE users SET role = ?, is_demo = 1 WHERE id = ?', [role, u.id])
} // IMPLIED ROLES: the kit's demo login is the business's own view in the preview (never admin; published = no demo)
// THE FIRST PUBLISHED BOOT (James AI 10-21, v1c): a publish with copy_data copies the preview's whole data.db. The platform sets APP_DB_FROM_PREVIEW=1 ONLY on the first
// deploy that copied it; then (roles on) no preview account, session, audit row or used token arrives in production: every non-demo user goes (their own owner_scoped rows
// go with them = preview test data; unowned rows and the demo's seed rows stay). Every published boot writes _boot.published_at once, wipe or not, so a later boot -- a
// redeploy, a scaffold roll, roles turned on later, the flag left set by mistake -- never deletes anything. No flag = nothing is ever deleted.
if (!PG) await store.exec('CREATE TABLE IF NOT EXISTS _boot (key TEXT PRIMARY KEY, value TEXT NOT NULL)') // pg: pgPlan made it
// v1e: the PREVIEW stamps its database (_boot.origin = 'preview'); a published first boot wipes preview accounts only from a database that carries that stamp (= copied from the
// preview) -- a production database from before v1e has no stamp and is NEVER wiped (an older app republished with its data kept)
if (!PUBLISHED) await store.run(PG ? "INSERT INTO _boot (key, value) VALUES ('origin', 'preview') ON CONFLICT (key) DO NOTHING" : "INSERT OR IGNORE INTO _boot (key, value) VALUES ('origin', 'preview')")
if (PUBLISHED && !(await store.get("SELECT 1 FROM _boot WHERE key = 'published_at'"))) {
  await store.tx(async (t) => {
    const fromPreview = setting('APP_DB_FROM_PREVIEW') === '1' || (await t.get("SELECT value FROM _boot WHERE key = 'origin'"))?.value === 'preview'
    if (ROLES && fromPreview) await t.exec('DELETE FROM sessions; DELETE FROM _audit; DELETE FROM _setup_used; DELETE FROM _auth_tokens; DELETE FROM users WHERE is_demo = 0')
    await t.run(PG ? "INSERT INTO _boot (key, value) VALUES ('origin', 'published') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value" : "INSERT OR REPLACE INTO _boot (key, value) VALUES ('origin', 'published')")
    await t.run("INSERT INTO _boot (key, value) VALUES ('published_at', ?)", [new Date().toISOString()])
  }) // BEGIN IMMEDIATE ... COMMIT; ROLLBACK + rethrow on any error
}
// v2 (Master 10-27, booking app B1: the demo CUSTOMER saw seeded bookings for "Priya Nair" -- every seed row was the demo's own): in a ROLES app an owner_scoped
// resource's seed rows belong to no one (the business's sample rows: staff / admin see them, a customer sees only what it books itself). A single-user app keeps
// today's rule (the demo owns its sample rows).
// SEED TOLERANCE (kits3 10-31, tracker rows 196 + 414 part 2; APP_SEED_TOLERANT=1 from the worker's CODE_APP_SEED_TOLERANT, default off): Swapnest s01 lost all 6 sample listings
// (a local photo path, a seller reference with no row) and 7f36792d crash-looped on a seed insert. On: one bad row never stops the boot or the other rows; a sample row keeps
// a same-origin image path (images/x.webp, /photos/x.jpg) in a url / image_url field, a reference that does not resolve becomes empty (never an invented row), a key that is not
// a field is left out. What still cannot go in is skipped and listed in /api/health seed_skipped [{resource, row, why}] -- never a default value made up for it.
const SEED_TOLERANT = process.env.APP_SEED_TOLERANT === '1'
const SEED_SKIPPED = []
for (const r of RES) {
  if (!Array.isArray(r.seed) || !r.seed.length || (await store.get(`SELECT COUNT(*) AS n FROM ${q(r.name)}`)).n > 0) continue
  const seedOwner = ROLES && r.owner_scoped ? null : demoId
  for (const [i, row0] of r.seed.entries()) {
    try {
      const row = SEED_TOLERANT && row0 && typeof row0 === 'object' && !Array.isArray(row0) ? Object.fromEntries(Object.entries(row0).filter(([k]) => (r.fields || []).some((f) => f.name === k))) : row0
      const v = await validate(r, await resolveRefs(row), { partial: false, ownerId: seedOwner, seed: SEED_TOLERANT }); if (v.errors) { console.error(`seed ${r.name}: ${JSON.stringify(v.errors)}`); if (SEED_TOLERANT) SEED_SKIPPED.push({ resource: r.name, row: i, why: Object.keys(v.errors).slice(0, 5).join(',') }); continue }
      await insertRow(r, v.values, seedOwner)
    } catch (e) { if (!SEED_TOLERANT) throw e; console.error(`seed ${r.name}[${i}]: ${String(e?.message ?? e).slice(0, 200)}`); SEED_SKIPPED.push({ resource: r.name, row: i, why: 'insert_failed' }) }
  }
}
async function resolveRefs (row) { if (!row || typeof row !== 'object' || Array.isArray(row)) return row; const o = { ...row }; for (const [k, v] of Object.entries(o)) { const m = /^\$ref:([a-z_][a-z0-9_]*)$/.exec(String(v)); if (m && byName[m[1]]) o[k] = (await store.get(`SELECT id FROM ${q(m[1])} ORDER BY id LIMIT 1`))?.id ?? null } return o }

// ---- validation: one human message per bad field (the field's label) ----
async function validate (r, input, { partial, ownerId, user, seed = false }) { // user (kits3 10-29): the signed-in caller -- a reference must point at a row THEY can read
  const errors = {}, values = {}
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { errors: { _: 'The body must be a JSON object' } }
  for (const f of r.fields || []) {
    if (r.computed && Object.prototype.hasOwnProperty.call(r.computed, f.name)) continue // v1g: the server writes it (applyComputed); a client's value is ignored
    const has = Object.prototype.hasOwnProperty.call(input, f.name)
    if (f.readonly && has) { errors[f.name] = `${label(f)} cannot be changed`; continue }
    let v = has ? input[f.name] : (partial ? undefined : f.default)
    if (v === undefined) { if (!partial && f.required) errors[f.name] = `${label(f)} is required`; continue }
    if (v === null || v === '') { if (f.required) errors[f.name] = `${label(f)} is required`; else values[f.name] = null; continue }
    const L = label(f)
    switch (f.type) {
      case 'string': case 'text': case 'email': case 'url': case 'image_url': case 'enum': case 'date': case 'datetime':
        if (typeof v !== 'string') { errors[f.name] = `${L} must be text`; break }
        v = v.trim()
        if (f.type === 'email' && !EMAIL.test(v)) errors[f.name] = `${L} is not a valid email address`
        else if ((f.type === 'url' || f.type === 'image_url') && !/^https?:\/\/\S+$/.test(v) && !(f.type === 'image_url' && /^images\/[\w.-]+\.(?:webp|jpe?g|png|avif|gif)$/i.test(v)) && !(seed && SEED_IMG_PATH.test(v))) errors[f.name] = `${L} must be a web address starting with http:// or https://` // v2 (A2): an image_url may be the project's own images/<file> (a photo TAO-1 drew for the row)
        else if (f.type === 'enum' && !f.values.includes(v)) errors[f.name] = `${L} must be one of: ${f.values.join(', ')}`
        else if (f.type === 'date' && !(DATE.test(v) && !isNaN(Date.parse(v)))) errors[f.name] = `${L} must be a date (YYYY-MM-DD)`
        else if (f.type === 'datetime' && isNaN(Date.parse(v))) errors[f.name] = `${L} must be a date and time`
        else if (f.max != null && v.length > f.max) errors[f.name] = `${L} must be at most ${f.max} characters`
        else if (f.min != null && v.length < f.min) errors[f.name] = `${L} must be at least ${f.min} characters`
        else values[f.name] = f.type === 'datetime' ? new Date(v).toISOString() : v
        break
      case 'int': case 'money': case 'ref': case 'number': {
        const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
        if (seed && f.type === 'ref' && !(typeof n === 'number' && Number.isInteger(n))) { values[f.name] = null; break } // SEED TOLERANCE: a reference written as a name / email / "$ref" to nothing = empty
        if (typeof n !== 'number' || !Number.isFinite(n) || (f.type !== 'number' && !Number.isInteger(n))) { errors[f.name] = `${L} must be a ${f.type === 'number' ? 'number' : 'whole number'}`; break }
        if (f.min != null && n < f.min) { errors[f.name] = `${L} must be at least ${f.min}`; break }
        if (f.max != null && n > f.max) { errors[f.name] = `${L} must be at most ${f.max}`; break }
        if (seed && f.type === 'ref' && (!Number.isInteger(n) || !(await asSys(() => store.get(`SELECT id FROM ${q(f.ref)} WHERE id = ?`, [n]))))) { values[f.name] = null; break } // SEED TOLERANCE: an unresolved sample reference = empty
        if (f.type === 'ref') { const t = byName[f.ref]; let row = null /* REFERENCE = READ (kits3 10-29, cod-50's bike app bf426c42: a customer could not book an owner-created slot -- slots is owner_scoped with read "any", and the old check added owner_id = the caller): a signed-in caller may reference a row exactly when the target's READ rule lets them read it (accessScope); signed out and the seed keep the old lookup */
          if (user) for (const verb of ['read', 'list']) { const sc = await accessScope(t, user, verb); if (sc.fail) continue; row = await asSys(() => store.get(`SELECT id FROM ${q(t.name)} WHERE id = ?${sc.cond ? ` AND ${sc.cond}` : ''}`, [n, ...(sc.args || [])])); if (row) break } // visible to the caller by the READ or the LIST rule ("read": "any" on an owner_scoped table reads only one's own rows, while "list": [..., "customer"] shows customers every row)
          else row = await asSys(() => store.get(`SELECT id FROM ${q(t.name)} WHERE id = ?${t.owner_scoped && ownerId != null ? ' AND owner_id = ?' : ''}`, t.owner_scoped && ownerId != null ? [n, ownerId] : [n]))
          if (!row) { errors[f.name] = `${L} does not exist`; break } } // the runtime's own existence check (its owner condition), as itself
        values[f.name] = n; break
      }
      case 'bool':
        if (typeof v !== 'boolean') { errors[f.name] = `${L} must be true or false`; break }
        values[f.name] = v ? 1 : 0; break
    }
  }
  for (const k of Object.keys(input)) if (!RESERVED.has(k) && !(r.fields || []).some((f) => f.name === k)) errors[k] = `${k} is not a field of ${r.label_one || r.name}`
  return Object.keys(errors).length ? { errors } : { values }
}
async function insertRow (r, values, ownerId) {
  const t = now(); const cols = ['created_at', 'updated_at', ...(r.owner_scoped ? ['owner_id'] : []), ...Object.keys(values)]
  const vals = [t, t, ...(r.owner_scoped ? [ownerId] : []), ...Object.values(values)]
  return Number((await store.run(`INSERT INTO ${q(r.name)} (${cols.map(q).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, vals)).lastId)
}
function out (r, row, viewer, names = null) { if (!row) return row; const o = { ...row }; for (const f of r.fields || []) if (f.visible_to != null && !canSee(r, f, row, viewer)) delete o[f.name]; if (exposeOwnerTo(r, viewer, row)) o.owner_name = (names && names.get(Number(row.owner_id))) ?? null; else delete o.owner_id; for (const f of r.fields || []) if (f.type === 'bool' && o[f.name] != null) o[f.name] = Boolean(o[f.name]); return o }

// ---- http helpers ----
function json (res, status, obj, headers = {}) { const b = status === 204 ? '' : JSON.stringify(obj); res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }); res.end(b) }
const fail = (res, status, code, message, fields) => json(res, status, { error: { code, message, ...(fields ? { fields } : {}) } })
function readBody (req) {
  return new Promise((ok, bad) => { let n = 0; const c = []; req.on('data', (d) => { n += d.length; if (n > MAX_BODY) { bad(Object.assign(new Error('The request body is too large'), { status: 413 })); req.destroy() } else c.push(d) }); req.on('end', () => { const s = Buffer.concat(c).toString('utf8'); if (!s) return ok({}); try { ok(JSON.parse(s)) } catch { bad(Object.assign(new Error('The body is not valid JSON'), { status: 400 })) } }); req.on('error', bad) })
}
function cookies (req) { const o = {}; for (const p of String(req.headers.cookie || '').split(';')) { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()) } return o }
const secure = (req) => String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https'
function sessionCookie (req, id, maxAge) { return `${COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure(req) ? '; Secure' : ''}` }
// v2: the runtime itself uses currentUserAsync (through the store). currentUser stays the SYNCHRONOUS v1 function (same SQL, same checks, on db) because a v1 backend/routes.js
// calls currentUser(req) without await; both share sessionUser so the demo / PUBLISHED / expiry rules cannot drift apart.
const SESSION_SQL = 'SELECT s.user_id, s.expires_at, u.email, u.name, u.role, u.is_demo FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?'
const sessionId = (req) => { if (!SESSION) return null; const sid = cookies(req)[COOKIE]; return sid && /^[A-Za-z0-9_-]{20,}$/.test(sid) ? sid : null }
function sessionUser (s) {
  if (PUBLISHED && s.is_demo) return null
  return { id: s.user_id, email: s.email, name: s.name, ...(ROLES ? { role: s.role } : {}) }
}
function currentUser (req) {
  if (PG) throw new Error('This app runs on Postgres: use await currentUserAsync(req), not currentUser(req)')
  const sid = sessionId(req); if (!sid) return null
  const s = db.prepare(SESSION_SQL).get(sid)
  if (!s) return null; if (s.expires_at < now()) { db.prepare('DELETE FROM sessions WHERE id = ?').run(sid); return null }
  return sessionUser(s)
}
async function currentUserAsync (req) { return asSys(() => currentUserSys(req)) } // the session lookup is the runtime's own auth path (users / sessions = app.sys)
async function currentUserSys (req) {
  const sid = sessionId(req); if (!sid) return null
  const hit = PG && SESS_CACHE.get(sid); const s = hit && Date.now() - hit.at < SESS_TTL_MS ? hit.s : await store.get(SESSION_SQL, [sid])
  if (PG && s && !(hit && hit.s === s)) { if (SESS_CACHE.size > 5000) SESS_CACHE.clear(); SESS_CACHE.set(sid, { s, at: Date.now() }) }
  if (!s) return null; if (s.expires_at < now()) { await store.run('DELETE FROM sessions WHERE id = ?', [sid]); return null }
  return sessionUser(s)
}
async function startSession (req, res, user, status = 200) {
  const id = randomBytes(32).toString('base64url'); await store.run('INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)', [id, user.id, new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString()])
  json(res, status, { user: { id: user.id, email: user.email, name: user.name, ...(ROLES ? { role: user.role } : {}) } }, { 'Set-Cookie': sessionCookie(req, id, SESSION_DAYS * 86_400) })
}
// failed logins: 10 per email per 15 minutes
const fails = new Map()
const tooMany = (email) => { const f = fails.get(email); return f && f.n >= 10 && Date.now() - f.at < 900_000 }
const noteFail = (email) => { const f = fails.get(email); fails.set(email, f && Date.now() - f.at < 900_000 ? { n: f.n + 1, at: f.at } : { n: 1, at: Date.now() }) }
// per client address: 10 registers per hour, 30 failed sign-ins per 15 minutes -- ONLY when the platform names a header it sets itself (APP_CLIENT_IP_HEADER, e.g.
// x-tao1-client-ip, written by the relay / apps host over any client value). x-forwarded-for is never trusted (a client can forge it), and behind the relay every
// visitor shares one socket address (one bucket would let anyone lock everyone out), so without the header only the per-email limit applies.
const IP_HEADER = String(setting('APP_CLIENT_IP_HEADER') || '').trim().toLowerCase()
const ipOf = (req) => { if (!/^x-[a-z0-9-]{1,40}$/.test(IP_HEADER)) return null; const v = String(req.headers[IP_HEADER] || '').trim(); return /^[0-9a-f.:]{3,45}$/i.test(v) ? v : null }
const ipHits = new Map()
const ipOver = (key, max, ms) => { if (key.endsWith(':null')) return false; const f = ipHits.get(key); return Boolean(f && f.n >= max && Date.now() - f.at < ms) }
const ipNote = (key, ms) => { if (key.endsWith(':null')) return; const f = ipHits.get(key); ipHits.set(key, f && Date.now() - f.at < ms ? { n: f.n + 1, at: f.at } : { n: 1, at: Date.now() }); if (ipHits.size > 50_000) ipHits.clear() }
// state changes from another site are refused (the cookie is SameSite=Lax too); a request without Origin / Sec-Fetch-Site (curl, the TAO-1 relay) passes
function crossSite (req) {
  if (String(req.headers['sec-fetch-site'] || '') === 'cross-site') return true
  const o = req.headers.origin; if (!o || o === 'null') return Boolean(o)
  let host; try { host = new URL(o).host } catch { return true }
  const mine = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim()
  return Boolean(mine) && host !== mine
}
const audit = (actor, target, action, from, to) => store.run('INSERT INTO _audit (at, actor_id, target_id, action, from_role, to_role) VALUES (?, ?, ?, ?, ?, ?)', [now(), actor ?? null, target ?? null, action, from ?? null, to ?? null])
const adminCount = async (exceptId) => (await store.get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND is_demo = 0 AND id <> ?", [exceptId ?? -1])).n
const txn = (fn) => store.tx(fn) // v2: BEGIN IMMEDIATE / COMMIT, ROLLBACK on a throw (the store's tx)
// the owner's one-time admin claim on a PUBLISHED app: the platform shows the token only in the owner's TAO-1 project panel; the app holds only its sha256
async function setupTokenOk (token) {
  const want = String(setting('APP_ADMIN_SETUP_HASH') || '').toLowerCase(); if (!/^[0-9a-f]{64}$/.test(want) || typeof token !== 'string' || token.length < 20 || token.length > 200) return false
  const exp = Date.parse(setting('APP_ADMIN_SETUP_EXPIRES') || ''); if (!Number.isFinite(exp) || Date.now() > exp) return false
  const got = createHash('sha256').update(token).digest(); return timingSafeEqual(got, Buffer.from(want, 'hex')) && !(await store.get('SELECT 1 FROM _setup_used WHERE hash = ?', [want]))
}
async function usersRoute (req, res, rest) { // ROLES admin routes: GET users, PATCH|DELETE users/<id>, GET audit, POST claim-admin
  const me = await currentUserAsync(req); if (!me) return fail(res, 401, 'auth_required', 'Sign in first')
  if (rest === 'claim-admin' && req.method === 'POST') {
    if (crossSite(req)) return fail(res, 403, 'forbidden', 'Cross-site request refused')
    if (ipOver('claim:' + ipOf(req), 10, 900_000)) return fail(res, 429, 'rate_limited', 'Too many tries; try again in 15 minutes')
    const b = await readBody(req); if (!(await setupTokenOk(b.token))) { ipNote('claim:' + ipOf(req), 900_000); return fail(res, 403, 'forbidden', 'This setup link is not valid or was already used') }
    await txn(async () => { const from = (await store.get('SELECT role FROM users WHERE id = ?', [me.id])).role; await store.run("UPDATE users SET role = 'admin' WHERE id = ?", [me.id]); await store.run('INSERT INTO _setup_used (hash, used_at, user_id) VALUES (?, ?, ?)', [String(setting('APP_ADMIN_SETUP_HASH')).toLowerCase(), now(), me.id]); await audit(me.id, me.id, 'claim_admin', from, 'admin') })
    return json(res, 200, { user: { ...me, role: 'admin' } })
  }
  if (me.role !== 'admin') return fail(res, 403, 'forbidden', 'Only an admin can do this')
  if (rest === 'users' && req.method === 'GET') return json(res, 200, { items: await store.all('SELECT id, email, name, role, created_at FROM users WHERE is_demo = 0 ORDER BY id') })
  if (rest === 'audit' && req.method === 'GET') return json(res, 200, { items: await store.all('SELECT * FROM _audit ORDER BY id DESC LIMIT 500') })
  const m = /^users\/(\d+)$/.exec(rest); if (!m) return fail(res, 404, 'not_found', 'No such route')
  if (crossSite(req)) return fail(res, 403, 'forbidden', 'Cross-site request refused')
  const id = Number(m[1])
  if (req.method === 'PATCH') {
    const b = await readBody(req); const to = b.role; const extra = Object.keys(b).filter((k) => k !== 'role')
    if (extra.length || !ROLES.includes(to)) return fail(res, 400, 'validation', `Role must be one of: ${ROLES.join(', ')}`, { role: `Role must be one of: ${ROLES.join(', ')}` })
    // v2: the reply is sent AFTER the transaction commits (a reply from inside the async tx could reach the client before COMMIT)
    const r = await txn(async () => {
      const u = await store.get('SELECT id, email, name, role, is_demo FROM users WHERE id = ?', [id]); if (!u) return [404, 'not_found', 'No such user']
      if (u.is_demo && to === 'admin') return [403, 'forbidden', 'The demo account can never be an admin']
      if (u.role === 'admin' && to !== 'admin' && (await adminCount(u.id)) === 0) return [409, 'last_admin', 'Make someone else admin first']
      if (u.role !== to) { await store.run('UPDATE users SET role = ? WHERE id = ?', [to, id]); await store.run('DELETE FROM sessions WHERE user_id = ? AND id <> ?', [id, cookies(req)[COOKIE] || '']); await audit(me.id, id, 'role_change', u.role, to) }
      return { user: { id: u.id, email: u.email, name: u.name, role: to } }
    })
    return Array.isArray(r) ? fail(res, ...r) : json(res, 200, r)
  }
  if (req.method === 'DELETE') {
    const r = await txn(async () => {
      const u = await store.get('SELECT id, role FROM users WHERE id = ?', [id]); if (!u) return [404, 'not_found', 'No such user']
      if (u.role === 'admin' && (await adminCount(u.id)) === 0) return [409, 'last_admin', 'Make someone else admin first']
      await store.run('DELETE FROM users WHERE id = ?', [id]); await audit(me.id, id, 'user_delete', u.role, null); return null
    })
    return r ? fail(res, ...r) : json(res, 204, null) // v2: after COMMIT
  }
  return fail(res, 405, 'method_not_allowed', 'Use GET, PATCH or DELETE')
}

// ---- THE CLAIM PAGE (runtime_claim_page_v1; Master 10-22: the owner's admin link must work on EVERY app, whatever kit it came from): GET /api/auth/claim on a roles app
// (explicit or implied). The platform's link is <app>/api/auth/claim#tao1-claim=<token>: the token is in the FRAGMENT (never sent to a server, Referrer-Policy no-referrer).
// The page keeps it in this tab's sessionStorage and clears the address at once, then: signed in -> "Make me the admin"; signed out -> sign in / create the account, then the
// claim. It talks only to this app's own /api/auth/* (same origin). Strict CSP with a per-response nonce, no framing, no-store. A non-roles app: 404 (no page).
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
// v1i-C PASSWORD RESET (kits3 10-29; DESIGN_v1i_C_reset_verify.md v2 -- Master 10-22 + 10-29; the site's apps mail relay lib/apps-mail-relay.mjs): opted in per app with
// "auth": {"password_reset": true} (absent = today: these routes 404). The platform sets APP_MAIL_RELAY_URL + APP_MAIL_RELAY_KEY + APP_PUBLIC_URL (a preview: the worker's own relay,
// which forwards the link's path only -- the site picks the host). The link is built from APP_PUBLIC_URL ONLY, never the request's Host (reset poisoning). The app never sends
// mail itself and never chooses the text: the relay sends one fixed template. A token: 24 random bytes, only its sha256 stored, 1 hour, one use; a reset ends every session and
// every other open token of that account. reset-request answers 202 FIRST, the same for an address that has no account (no enumeration); demo accounts never.
const RESET_ON = () => Boolean(SESSION && AUTH.password_reset === true)
const relayCfg = () => { const url = setting('APP_MAIL_RELAY_URL'), key = setting('APP_MAIL_RELAY_KEY'), pub = String(setting('APP_PUBLIC_URL') || '').replace(/\/+$/, ''); return url && key && /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?$/.test(pub) ? { url, key, pub } : null }
const tokHash = (t) => createHash('sha256').update(String(t)).digest('hex')
const RESET_TTL_MS = 3_600_000
async function sendReset (u) {
  const cfg = relayCfg(); if (!cfg) return
  const token = randomBytes(24).toString('base64url')
  await store.run('INSERT INTO _auth_tokens (hash, kind, user_id, expires_at, used_at) VALUES (?, ?, ?, ?, NULL)', [tokHash(token), 'reset', u.id, new Date(Date.now() + RESET_TTL_MS).toISOString()])
  await fetch(cfg.url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-tao1-app-mail-key': cfg.key, 'x-tao1-runtime': cfg.key }, body: JSON.stringify({ kind: 'reset', to: u.email, link: `${cfg.pub}/api/auth/reset#tao1-reset=${token}`, user_id: u.id, user_created_at: u.created_at, app_name: String(api.name || '').slice(0, 60) }), signal: AbortSignal.timeout(10_000) }).catch(() => {})
}
function resetPage (req, res) {
  const nonce = randomBytes(16).toString('base64'); const title = esc(api.name || 'this app')
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>New password · ${title}</title>
<style nonce="${nonce}">:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--ink:#16202a;--mute:#4a5663;--line:#d6dde2;--accent:#1f5fbf;--bad:#a31d1d}
@media (prefers-color-scheme:dark){:root{--bg:#0f1418;--card:#182129;--ink:#e8eef3;--mute:#b4c2ce;--line:#2b3842;--accent:#7fb0ff;--bad:#ffb3ad}}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}main{max-width:420px;margin:8vh auto;padding:0 16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:22px}h1{font-size:1.3rem;margin:0 0 6px}p{margin:0 0 12px;color:var(--mute)}
label{display:block;font-size:.95rem;margin:10px 0 4px}input{box-sizing:border-box;width:100%;padding:11px 12px;border:1px solid var(--line);border-radius:9px;background:transparent;color:inherit;font:inherit}
button{width:100%;min-height:44px;margin-top:14px;padding:10px 14px;border-radius:9px;border:1px solid var(--accent);background:var(--accent);color:#fff;font:inherit;cursor:pointer}#msg{min-height:1.5em;margin-top:12px}#msg.bad{color:var(--bad)}[hidden]{display:none}</style></head>
<body><main><div class="card"><h1>Choose a new password</h1><p>For your account on ${title}.</p>
<form id="f"><label for="pw">New password (at least 8 characters)</label><input id="pw" type="password" autocomplete="new-password" minlength="8" required>
<label for="pw2">The same password again</label><input id="pw2" type="password" autocomplete="new-password" minlength="8" required><button type="submit">Save the new password</button></form>
<div id="msg" role="status"></div></div></main>
<script nonce="${nonce}">(function(){var m=/[#&]tao1-reset=([A-Za-z0-9_-]{16,128})/.exec(location.hash);var t=m?m[1]:null;if(m){history.replaceState(null,'',location.pathname)}var f=document.getElementById('f'),msg=document.getElementById('msg');
function say(x,bad){msg.className=bad?'bad':'';msg.textContent=x}
if(!t){f.hidden=true;say('This link is missing its code. Ask the app for a new reset email.',true);return}
f.addEventListener('submit',function(e){e.preventDefault();var a=document.getElementById('pw').value,b=document.getElementById('pw2').value;if(a!==b){say('The two passwords are different.',true);return}
fetch('/api/auth/reset',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token:t,password:a})}).then(function(r){return r.json().catch(function(){return null}).then(function(j){return{ok:r.ok,j:j}})}).then(function(x){if(x.ok){f.hidden=true;say('Your password is changed. You can sign in with it now.')}else{say((x.j&&x.j.error&&x.j.error.message)||'That did not work. Ask for a new reset email.',true)}}).catch(function(){say('No connection. Try again.',true)})})})()</script></body></html>`
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`, 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff' })
  res.end(req.method === 'HEAD' ? undefined : html)
}
function claimPage (req, res) {
  const nonce = randomBytes(16).toString('base64')
  const title = esc(api.name || 'this app')
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Become the admin · ${title}</title>
<style nonce="${nonce}">:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--ink:#16202a;--mute:#5b6875;--line:#d6dde2;--accent:#1f5fbf;--bad:#a31d1d}
@media (prefers-color-scheme:dark){:root{--bg:#0f1418;--card:#182129;--ink:#e8eef3;--mute:#9fb0be;--line:#2b3842;--accent:#7fb0ff;--bad:#ffb3ad}}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}main{max-width:420px;margin:8vh auto;padding:0 16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:22px}h1{font-size:1.3rem;margin:0 0 6px}p{margin:0 0 12px;color:var(--mute)}
label{display:block;font-size:.9rem;margin:10px 0 4px}input{box-sizing:border-box;width:100%;padding:11px 12px;border:1px solid var(--line);border-radius:9px;background:transparent;color:inherit;font:inherit}
.row{display:flex;gap:8px;margin-top:14px;flex-wrap:wrap}button{flex:1;min-height:44px;padding:10px 14px;border-radius:9px;border:1px solid var(--line);background:transparent;color:inherit;font:inherit;cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}#msg{min-height:1.5em;margin-top:12px}#msg.bad{color:var(--bad)}[hidden]{display:none}</style></head>
<body><main><div class="card"><h1>Become the admin of ${title}</h1><p id="lead">Checking your link…</p>
<form id="auth" hidden><label for="email">Email</label><input id="email" type="email" autocomplete="username" required>
<label for="pw">Password (at least 8 characters)</label><input id="pw" type="password" autocomplete="current-password" minlength="8" required>
<div class="row"><button type="submit" class="primary" id="in">Sign in</button><button type="button" id="up">Create my account</button></div></form>
<div class="row" id="claimRow" hidden><button type="button" class="primary" id="claim">Make me the admin</button></div><p id="msg" role="status"></p></div></main>
<script nonce="${nonce}">(function(){var K='tao1-claim';var m=/[#&]tao1-claim=([A-Za-z0-9_-]{20,200})/.exec(location.hash);if(m){try{sessionStorage.setItem(K,m[1])}catch(e){}history.replaceState(null,'',location.pathname)}
var tok=null;try{tok=sessionStorage.getItem(K)}catch(e){}if(!tok&&m)tok=m[1];var $=function(i){return document.getElementById(i)};var say=function(t,bad){$('msg').textContent=t;$('msg').className=bad?'bad':''};
function call(p,b){return fetch('/api/auth/'+p,{method:b?'POST':'GET',credentials:'same-origin',headers:b?{'content-type':'application/json'}:{},body:b?JSON.stringify(b):undefined}).then(function(r){return r.json().catch(function(){return{}}).then(function(j){return{status:r.status,j:j}})})}
function claim(){say('Making you the admin…');call('claim-admin',{token:tok}).then(function(r){if(r.status===200){try{sessionStorage.removeItem(K)}catch(e){}$('claimRow').hidden=true;$('auth').hidden=true;$('lead').textContent='Done. You are the admin of this app.';say('');var a=document.createElement('a');a.href='/';a.textContent='Open the app';$('msg').append(a)}else{if(r.status===403){try{sessionStorage.removeItem(K)}catch(e){}}say((r.j&&r.j.error&&r.j.error.message)||'That did not work. Make a new admin link in TAO-1 and try again.',true)}})}
function signedIn(u){$('auth').hidden=true;if(u.role==='admin'){$('lead').textContent='You ('+u.email+') are already the admin of this app.';return}$('lead').textContent='Signed in as '+u.email+'. Make this account the admin?';$('claimRow').hidden=false}
if(!tok){$('lead').textContent='This page needs the admin link from your TAO-1 project. Open the link from TAO-1 again (or make a new one there).';return}
$('claim').addEventListener('click',claim);
function go(p){var e=$('email').value.trim(),w=$('pw').value;if(!e||w.length<8){say('Enter your email and a password of at least 8 characters.',true);return}say(p==='login'?'Signing in…':'Creating your account…');call(p,{email:e,password:w}).then(function(r){if(r.status<300&&r.j&&r.j.user){claim()}else say((r.j&&r.j.error&&r.j.error.message)||'That did not work.',true)})}
$('auth').addEventListener('submit',function(ev){ev.preventDefault();go('login')});$('up').addEventListener('click',function(){go('register')});
call('me').then(function(r){if(r.status===200&&r.j&&r.j.user)signedIn(r.j.user);else{$('lead').textContent='Sign in with the account you want to be the admin, or create it now.';$('auth').hidden=false}})})()</script></body></html>`
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`, 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff' })
  res.end(req.method === 'HEAD' ? undefined : html)
}

// ---- auth routes ----
// AUTH ALIASES (kits3 10-31, tracker row 240; integrator's API_ROUTES check reads the marker line below -- keep it ONE uncommented line): a page that calls a common other
// name for an auth route (signup, signin, forgot, whoami, ...) reaches the SAME handler as the canonical one. Lower-cased, '-' and '_' ignored; one segment only (users/<id>
// is never touched); join / current / profile / account / user are NOT aliases. reset_v1 = reset-request / reset exist (still only with "auth": {"password_reset": true}).
const RUNTIME_FEATURES = ['auth_aliases_v1', 'reset_v1']
const AUTH_ALIASES = Object.freeze({ signup: 'register', createaccount: 'register', signin: 'login', authenticate: 'login', signout: 'logout', forgot: 'reset-request', forgotpassword: 'reset-request', resetpasswordrequest: 'reset-request', passwordresetrequest: 'reset-request', resetrequest: 'reset-request', whoami: 'me', session: 'me', currentuser: 'me' })
const authAction = (a) => { const s = String(a); if (s.includes('/')) return s; const k = s.toLowerCase().replace(/[-_]/g, ''); return Object.prototype.hasOwnProperty.call(AUTH_ALIASES, k) ? AUTH_ALIASES[k] : s }
// ---- GOOGLE SIGN-IN FOR VISITORS (row 796, jtao contract ROW796_CONTRACT_PROPOSAL_2026-11-03.md; integrator 11-03; default OFF = today: these routes 404 and me() is unchanged) ----
// "auth": {"google": true} in api.json AND the platform's APP_GOOGLE_START_URL + APP_GOOGLE_REDEEM_URL in the app env (written only when the site's SITE_APP_VISITOR_GOOGLE lets the app through). start: GET /api/auth/google/start?return=<same-origin path>
// -> a 10-minute HttpOnly state cookie (random r + the return path) and a 302 to the central start with n = sha256(r). The central callback sends the browser back to GET /api/auth/google/redeem?code=<one-time>; the runtime POSTs the code to
// the platform (server to server; the per-app key is inside the URL), requires sha256(r) == the n the platform bound the code to (login fixation), finds the user by VERIFIED email or creates one with the app's DEFAULT role (never admin from Google
// alone; demo accounts never), starts the SAME session cookie as the password login (the session id carries the prefix `goog_`, which is how me() says provider:'google'), and 302s to the return path. Any failure: 302 to the return path with ?auth_error=<code>.
const GOOGLE_PREFIX = 'goog_', GOOGLE_COOKIE = 'tao1_g'
const googleUrl = (k) => { const v = String(setting(k) || ''); return /^(https:\/\/[A-Za-z0-9.-]+(?::\d+)?|http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?)(\/[^\s]*)?$/.test(v) ? v : null }
const GOOGLE_ON = () => Boolean(SESSION && AUTH.google === true && googleUrl('APP_GOOGLE_START_URL') && googleUrl('APP_GOOGLE_REDEEM_URL'))
const googleReturn = (v) => { const t = String(v ?? ''); return /^\/(?![/\\])[A-Za-z0-9\-._~!$&'()*+,;=:@%/?#]{0,299}$/.test(t) ? t : '/' }
const GOOGLE_ERRORS = new Set(['bad_code', 'signups_closed', 'sign_in_paused', 'email_stopped', 'unverified_email', 'state', 'unavailable', 'disabled'])
const googleBack = (req, res, ret, err, extra = []) => {
  const u = new URL(googleReturn(ret), 'http://x'); if (err) u.searchParams.set('auth_error', GOOGLE_ERRORS.has(err) ? err : 'unavailable')
  res.writeHead(302, { Location: u.pathname + u.search + u.hash, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Set-Cookie': [`${GOOGLE_COOKIE}=; Path=/api/auth/google; HttpOnly; SameSite=Lax; Max-Age=0${secure(req) ? '; Secure' : ''}`, ...extra] }); res.end()
}
async function googleRoute (req, res, action) {
  if (req.method !== 'GET') return fail(res, 405, 'method_not_allowed', 'Use GET')
  const url = new URL(req.url, 'http://x')
  if (action === 'google/start') {
    const r = randomBytes(24).toString('base64url'); const ret = googleReturn(url.searchParams.get('return')); const start = googleUrl('APP_GOOGLE_START_URL')
    const to = new URL(start); to.searchParams.set('n', createHash('sha256').update(r).digest('hex')); to.searchParams.set('mode', 'redirect')
    res.writeHead(302, { Location: to.toString(), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Set-Cookie': `${GOOGLE_COOKIE}=${r}.${Buffer.from(ret).toString('base64url')}; Path=/api/auth/google; HttpOnly; SameSite=Lax; Max-Age=600${secure(req) ? '; Secure' : ''}` }); return res.end()
  }
  // redeem
  const raw = String(cookies(req)[GOOGLE_COOKIE] || ''); const dot = raw.indexOf('.'); const r = dot > 0 ? raw.slice(0, dot) : ''; let ret = '/'; try { ret = googleReturn(Buffer.from(raw.slice(dot + 1), 'base64url').toString('utf8')) } catch { /* '/' */ }
  const code = String(url.searchParams.get('code') || '')
  if (!/^[A-Za-z0-9_-]{16,200}$/.test(r) || !/^[A-Za-z0-9_-]{16,200}$/.test(code)) return googleBack(req, res, ret, 'state')
  if (ipOver('gr:' + ipOf(req), 30, 600_000)) return googleBack(req, res, ret, 'unavailable'); ipNote('gr:' + ipOf(req), 600_000)
  let got = null; try { const f = await fetch(googleUrl('APP_GOOGLE_REDEEM_URL'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }), signal: AbortSignal.timeout(10_000) }); got = { status: f.status, body: await f.json().catch(() => null) } } catch { return googleBack(req, res, ret, 'unavailable') }
  const b = got.body
  if (got.status !== 200 || !b || b.ok !== true) return googleBack(req, res, ret, b && GOOGLE_ERRORS.has(b.error) ? b.error : 'unavailable')
  const want = createHash('sha256').update(r).digest(); const have = Buffer.from(/^[0-9a-f]{64}$/.test(String(b.n)) ? b.n : '0'.repeat(64), 'hex')
  if (!timingSafeEqual(want, have)) return googleBack(req, res, ret, 'state')
  const email = String(b.email || '').trim().toLowerCase(); if (b.email_verified !== true || !EMAIL.test(email) || email.length > 254) return googleBack(req, res, ret, 'unverified_email')
  let user = await store.get('SELECT id, email, name, role, is_demo FROM users WHERE email = ?', [email])
  if (user && user.is_demo) return googleBack(req, res, ret, 'disabled')
  if (!user) {
    if (ROLES && AUTH.signup === 'closed' && (await adminCount()) > 0) return googleBack(req, res, ret, 'signups_closed')
    const name = String(b.name || '').trim().slice(0, 120) || email.split('@')[0]; const role = ROLES ? DEFAULT_ROLE : null; const pwHash = hashPassword(randomBytes(32).toString('base64url'))
    const id = Number((await store.run('INSERT INTO users (email, name, pw_hash, created_at, role) VALUES (?, ?, ?, ?, ?)', [email, name, pwHash, now(), role])).lastId); user = { id, email, name, role }
  }
  const sid = GOOGLE_PREFIX + randomBytes(32).toString('base64url'); await store.run('INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)', [sid, user.id, new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString()])
  return googleBack(req, res, ret, null, [sessionCookie(req, sid, SESSION_DAYS * 86_400)])
}
async function authRoute (req, res, action) {
  if (!SESSION) return fail(res, 404, 'not_found', 'This app has no sign-in')
  if (RUNTIME_FEATURES.includes('auth_aliases_v1')) action = authAction(action)
  if ((action === 'google/start' || action === 'google/redeem') && GOOGLE_ON()) return await googleRoute(req, res, action) // row 796 (default off: the two paths fall through to today's not-found)
  if (action === 'claim' && (req.method === 'GET' || req.method === 'HEAD')) return ROLES ? claimPage(req, res) : fail(res, 404, 'not_found', 'This app has no admin sign-in')
  if (ROLES && (action === 'users' || action === 'audit' || action === 'claim-admin' || action.startsWith('users/'))) return await usersRoute(req, res, action)
  if (action === 'calendar-key' && RES.some((r) => r.calendar)) { // CALENDAR FEED: POST = a new subscribe key (the old one stops working), DELETE = none
    const u = await currentUserAsync(req); if (!u) return fail(res, 401, 'auth_required', 'Sign in first'); if (crossSite(req)) return fail(res, 403, 'forbidden', 'Cross-site request refused')
    if (req.method === 'POST') { const key = randomBytes(24).toString('base64url'); await store.run('UPDATE users SET cal_key_hash = ? WHERE id = ?', [createHash('sha256').update(key).digest('hex'), u.id]); res.setHeader('Cache-Control', 'no-store'); return json(res, 200, { key, feeds: RES.filter((r) => r.calendar).map((r) => `${r.path}.ics?key=${key}`) }) }
    if (req.method === 'DELETE') { await store.run('UPDATE users SET cal_key_hash = NULL WHERE id = ?', [u.id]); return json(res, 204, null) }
    return fail(res, 405, 'method_not_allowed', 'Use POST or DELETE')
  }
  if (req.method !== 'GET' && crossSite(req)) return fail(res, 403, 'forbidden', 'Cross-site request refused')
  if (action === 'me' && req.method === 'GET') { const u = await currentUserAsync(req); const gp = GOOGLE_ON() ? { provider: String(sessionId(req) || '').startsWith(GOOGLE_PREFIX) ? 'google' : 'password' } : null; return u ? json(res, 200, gp ? { user: { ...u, ...gp }, ...gp } : { user: u }) : fail(res, 401, 'auth_required', 'Not signed in') }
  if (action === 'logout' && req.method === 'POST') { const sid = cookies(req)[COOKIE]; if (sid) await store.run('DELETE FROM sessions WHERE id = ?', [sid]); return json(res, 204, null, { 'Set-Cookie': sessionCookie(req, '', 0) }) }
  if ((action === 'login' || action === 'register') && req.method === 'POST') {
    const b = await readBody(req); const email = String(b.email || '').trim().toLowerCase(); const pw = String(b.password || '')
    const fields = {}; if (!EMAIL.test(email)) fields.email = 'Email is not a valid email address'; if (pw.length < 8) fields.password = 'Password must be at least 8 characters'
    if (Object.keys(fields).length) return fail(res, 400, 'validation', 'Check the highlighted fields', fields)
    if (action === 'register') {
      if (ipOver('reg:' + ipOf(req), 10, 3_600_000)) return fail(res, 429, 'rate_limited', 'Too many new accounts from here; try again later')
      if (ROLES && AUTH.signup === 'closed' && (await adminCount()) > 0) return fail(res, 403, 'forbidden', 'Sign-up is closed; ask an admin for an account')
      if (await store.get('SELECT 1 FROM users WHERE email = ?', [email])) return fail(res, 409, 'conflict', 'An account with this email already exists', { email: 'An account with this email already exists' })
      const name = String(b.name || '').trim().slice(0, 120) || email.split('@')[0]
      ipNote('reg:' + ipOf(req), 3_600_000); const pwHash = hashPassword(pw) // body.role is never read: a role comes only from the rules below
      const { id, role } = await txn(async () => { // ROLES: in the PREVIEW the first real account is admin (the builder testing); a PUBLISHED app gives default_role until the owner claims admin with the setup token
        const role = ROLES ? (!PUBLISHED && previewAdminFor(email) && (await adminCount()) === 0 ? 'admin' : DEFAULT_ROLE) : null
        const id = Number((await store.run('INSERT INTO users (email, name, pw_hash, created_at, role) VALUES (?, ?, ?, ?, ?)', [email, name, pwHash, now(), role])).lastId)
        if (role === 'admin') await audit(id, id, 'first_admin', null, 'admin'); return { id, role } })
      return await startSession(req, res, { id, email, name, role })
    }
    if (tooMany(email) || ipOver('login:' + ipOf(req), 30, 900_000)) return fail(res, 429, 'rate_limited', 'Too many failed sign-ins; try again in 15 minutes')
    const u = await store.get('SELECT id, email, name, pw_hash, role, is_demo FROM users WHERE email = ?', [email])
    if (!u || !checkPassword(pw, u.pw_hash) || (PUBLISHED && u.is_demo)) { noteFail(email); ipNote('login:' + ipOf(req), 900_000); return fail(res, 401, 'auth_required', 'Wrong email or password') }
    fails.delete(email); return await startSession(req, res, u)
  }
  // k46c CHANGE PASSWORD (signed in, the current password required -- never a bare "trust me, I'm signed in": a stolen session cookie alone must not be enough to lock the real owner out)
  if ((action === 'reset-request' || action === 'reset') && !RESET_ON()) return fail(res, 404, 'not_found', 'No such route') // v1i-C: not opted in = today
  if (action === 'reset-request' && req.method === 'POST') {
    if (!relayCfg()) return fail(res, 503, 'mail_not_configured', 'Password reset is not set up for this app yet')
    const ip = ipOf(req); const b = await readBody(req); const email = String(b.email || '').trim().toLowerCase()
    if (ipOver('rr:' + ip, 5, 900_000) || (email && ipOver('re:' + email, 3, 3_600_000))) return fail(res, 429, 'rate_limited', 'Too many requests; try again later')
    ipNote('rr:' + ip, 900_000); if (email) ipNote('re:' + email, 3_600_000)
    json(res, 202, { ok: true }) // FIRST: the same answer, at the same moment, whether or not this address has an account
    if (EMAIL.test(email)) { try { const u = await store.get('SELECT id, email, created_at, is_demo FROM users WHERE email = ?', [email]); if (u && !Number(u.is_demo)) await sendReset(u) } catch {} }
    return
  }
  if (action === 'reset' && (req.method === 'GET' || req.method === 'HEAD')) return resetPage(req, res)
  if (action === 'reset' && req.method === 'POST') {
    const ip = ipOf(req); if (ipOver('rs:' + ip, 10, 900_000)) return fail(res, 429, 'rate_limited', 'Too many tries; try again in 15 minutes')
    const b = await readBody(req); const token = String(b.token || ''), pw = String(b.password || '')
    const bad = () => { ipNote('rs:' + ip, 900_000); return fail(res, 400, 'invalid_or_expired', 'This reset link is invalid or has expired. Ask for a new one.') } // one answer for unknown / used / expired
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) return bad()
    if (pw.length < 8) return fail(res, 400, 'validation', 'Check the highlighted fields', { password: 'Password must be at least 8 characters' })
    const h = tokHash(token)
    const done = await txn(async () => {
      const row = await store.get("SELECT user_id, expires_at, used_at FROM _auth_tokens WHERE hash = ? AND kind = 'reset'", [h])
      if (!row || row.used_at || !(Date.parse(row.expires_at) > Date.now())) return null
      const u = await store.get('SELECT id, is_demo FROM users WHERE id = ?', [row.user_id]); if (!u || Number(u.is_demo)) return null
      await store.run('UPDATE users SET pw_hash = ? WHERE id = ?', [hashPassword(pw), u.id]); await store.run('UPDATE _auth_tokens SET used_at = ? WHERE hash = ?', [now(), h])
      await store.run('DELETE FROM _auth_tokens WHERE user_id = ? AND used_at IS NULL', [u.id]); await store.run('DELETE FROM sessions WHERE user_id = ?', [u.id]); await audit(u.id, u.id, 'password_reset', null, null)
      return u.id
    })
    return done == null ? bad() : json(res, 200, { ok: true })
  }
  if (action === 'password' && req.method === 'POST') {
    const me = await currentUserAsync(req); if (!me) return fail(res, 401, 'auth_required', 'Sign in first')
    if (ipOver('pw:' + ipOf(req), 10, 900_000)) return fail(res, 429, 'rate_limited', 'Too many tries; try again in 15 minutes')
    const b = await readBody(req); const cur = String(b.current || ''), next = String(b.new || '')
    const u = await store.get('SELECT pw_hash FROM users WHERE id = ?', [me.id])
    if (!checkPassword(cur, u.pw_hash)) { ipNote('pw:' + ipOf(req), 900_000); return fail(res, 401, 'auth_required', 'Your current password is wrong', { current: 'Your current password is wrong' }) }
    if (next.length < 8) return fail(res, 400, 'validation', 'Check the highlighted fields', { new: 'Password must be at least 8 characters' })
    const sid = cookies(req)[COOKIE]
    await txn(async () => { await store.run('UPDATE users SET pw_hash = ? WHERE id = ?', [hashPassword(next), me.id]); await store.run('DELETE FROM sessions WHERE user_id = ? AND id <> ?', [me.id, sid || '']); await audit(me.id, me.id, 'password_change', null, null) })
    return json(res, 200, { user: me })
  }
  // k46c DELETE MY ACCOUNT (with the password -- never from a bare signed-in session): removes the user and every row they own; the last admin of a
  // roles app must make someone else admin first (the same rule PATCH/DELETE users/<id> already enforces, so the app is never left with none)
  if (action === 'delete-account' && req.method === 'POST') {
    const me = await currentUserAsync(req); if (!me) return fail(res, 401, 'auth_required', 'Sign in first')
    if (ipOver('del:' + ipOf(req), 10, 900_000)) return fail(res, 429, 'rate_limited', 'Too many tries; try again in 15 minutes')
    const b = await readBody(req)
    const u = await store.get('SELECT pw_hash, role FROM users WHERE id = ?', [me.id])
    if (!checkPassword(String(b.password || ''), u.pw_hash)) { ipNote('del:' + ipOf(req), 900_000); return fail(res, 401, 'auth_required', 'Your password is wrong', { password: 'Your password is wrong' }) }
    if (ROLES && u.role === 'admin' && (await adminCount(me.id)) === 0) return fail(res, 409, 'last_admin', 'Make someone else admin first')
    await txn(async () => { for (const r of RES) if (r.owner_scoped) await store.run(`DELETE FROM ${q(r.name)} WHERE owner_id = ?`, [me.id]); await audit(me.id, me.id, 'self_delete', u.role ?? null, null); await store.run('DELETE FROM users WHERE id = ?', [me.id]) })
    return json(res, 204, null, { 'Set-Cookie': sessionCookie(req, '', 0) })
  }
  return fail(res, 404, 'not_found', 'No such route')
}

// ---- calendar feed (Master 10-21: an .ics download / subscription from the app's own data) ----
// GET <path>.ics with the session cookie (a download), or ?key=<subscribe key> (a calendar app: no cookie). The SAME rules as the list: sign-in, owner_scoped, resource.access.
// James AI 10-21 (feed injection): EVERY line break a parser might honour (CRLF, lone CR, LF, U+2028/2029, NEL) becomes the two characters \n, and every other control character goes,
// so a title / location / description can never start a new property (an alarm, an attendee) in a feed someone else subscribes to
const icsText = (v) => String(v ?? '').replace(/\r\n|\r|\n|\u2028|\u2029|\u0085/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n')
const icsFold = (line) => { const out = []; let cur = ''; for (const ch of line) { if (Buffer.byteLength(cur + ch) > 74) { out.push(cur); cur = ' ' + ch } else cur += ch } out.push(cur); return out.join('\r\n') }
const icsDate = (v, type) => { if (type === 'date') { const d = String(v).replace(/-/g, ''); return /^\d{8}$/.test(d) ? `;VALUE=DATE:${d}` : null } const t = Date.parse(v); return Number.isFinite(t) ? ':' + new Date(t).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '') : null }
const nextDay = (d) => { const t = new Date(`${d}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + 1); return t.toISOString().slice(0, 10) }
async function icsRoute (req, res, r, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'method_not_allowed', 'GET only')
  const key = url.searchParams.get('key'); let user = null
  if (key != null) { if (!SESSION || !/^[A-Za-z0-9_-]{20,64}$/.test(key)) return fail(res, 404, 'not_found', 'No such calendar'); const u = await store.get('SELECT id, email, name, role, is_demo FROM users WHERE cal_key_hash = ?', [createHash('sha256').update(key).digest('hex')]); if (!u || (PUBLISHED && u.is_demo)) return fail(res, 404, 'not_found', 'No such calendar'); user = { id: u.id, role: u.role } }
  else user = await currentUserAsync(req)
  if (SESSION && AUTH.required && !user) return fail(res, 401, 'auth_required', 'Sign in first')
  const sc = await accessScope(r, user, 'list'); if (sc.fail) return fail(res, ...sc.fail) // the same rows as GET <path> (owner / roles / v1g assignee)
  const c = r.calendar; const F = (n) => (r.fields || []).find((f) => f.name === n)
  const rows = await store.all(`SELECT * FROM ${q(r.name)} WHERE ${q(c.start)} IS NOT NULL${sc.cond ? ` AND ${sc.cond}` : ''} ORDER BY ${q(c.start)} LIMIT 1000`, sc.args)
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'app').split(',')[0].trim().replace(/[^a-z0-9.:-]/gi, '')
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', `PRODID:-//TAO-1//${icsText(api.name || 'app')}//EN`, 'CALSCALE:GREGORIAN', `X-WR-CALNAME:${icsText(`${api.name || 'App'} · ${r.label || r.name}`)}`]
  for (const row of rows) {
    const st = icsDate(row[c.start], F(c.start).type); if (!st) continue
    const en = c.end && row[c.end] != null ? icsDate(row[c.end], F(c.end).type) : F(c.start).type === 'date' ? icsDate(nextDay(String(row[c.start])), 'date') : icsDate(new Date(Date.parse(row[c.start]) + 3_600_000).toISOString(), 'datetime')
    lines.push('BEGIN:VEVENT', `UID:${r.name}-${row.id}@${host}`, `DTSTAMP:${stamp}`, `DTSTART${st}`, ...(en ? [`DTEND${en}`] : []), `SUMMARY:${icsText(row[c.title] ?? '')}`,
      ...(c.location && row[c.location] != null ? [`LOCATION:${icsText(row[c.location])}`] : []), ...(c.description && row[c.description] != null ? [`DESCRIPTION:${icsText(row[c.description])}`] : []), 'END:VEVENT')
  }
  lines.push('END:VCALENDAR')
  res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8', 'Content-Disposition': `${key != null ? 'inline' : 'attachment'}; filename="${r.name}.ics"`, 'Cache-Control': 'no-store' })
  res.end(req.method === 'HEAD' ? undefined : lines.map(icsFold).join('\r\n') + '\r\n')
}

// ---- v1g helpers: who may do VERB on R (and on which rows), who sees a visible_to field, the computed values ----
/** -> {fail: [status, code, message]} | {cond: SQL or null, args: [...], viewer} -- the rows the caller may reach (owner_scoped, "owner", "assignee"), shared by the routes and the calendar */
async function accessScope (r, user, verb, depth = 0) {
  if (verb === 'create' && !user && publicCreate(r)) return { cond: null, args: [], viewer: null, public: true } // k87d: a signed-out visitor's submission
  if (PUBLISHED_PUBLIC_READ && !user && (verb === 'list' || verb === 'read')) { const pc = publishedCond(r); if (pc) return { cond: pc.sql, args: pc.args, viewer: null, public: true } } // PUBLISHED PUBLIC READ: a signed-out visitor reads the published rows only
  let scoped = r.owner_scoped && SESSION; if (scoped && !user) return { fail: [401, 'auth_required', 'Sign in first'] }
  let who = r.access?.[verb]; let assignee = false; let bizRows = false
  if (who == null && r.access != null && ACCESS_DEFAULT_DENY) who = missingVerbWho(r, verb) // ACCESS DEFAULT DENY: an access object that omits this verb never opens it
  if (who == null && user && SAFE_DEFAULT && r.access == null) { // SAFE SIGNUP: no access rule -> every role but the default one has it all; the default role its own rows, or read only
    const staff = ROLES.filter((x) => x !== DEFAULT_ROLE)
    who = r.owner_scoped ? [...staff, 'owner'] : !catalogue(r) ? (verb === 'create' ? 'any' : staff) : (verb === 'list' || verb === 'read') ? 'any' : staff
  }
  // k46c PRIVATE BY DEFAULT (integrator's /api/profiles, Master 10-28): no explicit access rule (ROLES app or not) + signed out + the resource
  // carries user data (hasPersonalData) = never readable -- an app must say `"public": true` on purpose. A non-personal resource like "holidays"
  // is untouched by this rule.
  if (who == null && !user && r.access == null && (verb === 'list' || verb === 'read') && !r.public && hasPersonalData(r)) return { fail: [401, 'auth_required', 'Sign in first'] }
  if (SIGNUP_FLOOR && user && ROLES && SELF_ROLES.has(user.role) && !r.owner_scoped && (verb === 'read' || verb === 'list') && r.public !== true && !allRowsOf(r).includes(user.role) && (r.private === true || hasPersonalData(r))) return { fail: [403, 'forbidden', 'Your account cannot do this'] } // APP_SIGNUP_ROW_FLOOR (P0 row 1016, kits3 kn3: a new sign-up listed in a NON-owner_scoped personal table saw 4 clients' emails): the self-signup role never reads/lists such a table's rows unless the resource opts in with all_rows (names the role) or public; staff, admin and owner_scoped tables are untouched
  if (ADMIN_SEES_ALL && user && user.role === 'admin' && ROLES?.includes('admin') && r.owner_scoped && !r.private && (verb === 'read' || verb === 'list')) return { cond: null, args: [], viewer: await viewerOf(r, user) } // APP_ADMIN_SEES_ALL
  if (who != null) { // ROLES access: "any" = any signed-in user; a listed role sees every row; "owner" = only the caller's own rows; "assignee" = rows assigned to the caller; else 403
    const list = Array.isArray(who) ? who : [who]
    if (!user && SIGNED_OUT_PUBLIC_READ && (verb === 'list' || verb === 'read') && !r.owner_scoped && list.includes('any') && (r.public === true || catalogue(r))) return { cond: null, args: [], viewer: null, public: true } // D1081 (founder P0 #1, row 457; harness2 11-23): a list the app declares for everyone ('any' + "public": true, or a catalogue by name) is listable / readable SIGNED OUT; owner_scoped tables, personal tables without "public", and every write are unchanged
    if (!user) return { fail: [401, 'auth_required', 'Sign in first'] }; const urole = effRole(user, list)
    const selfRows = OWNER_ROWS && scoped && SELF_ROLES.has(urole) && !allRowsOf(r).includes(urole) // OWNER ROWS: a listed SELF-SIGNUP role reaches its own rows only (all rows only via all_rows)
    if (list.includes('any') || list.includes('public') || list.includes(urole)) scoped = scoped && !(list.includes(urole) && !selfRows)
    else if (list.includes('owner') || (list.includes('assignee') && r.assignee)) { scoped = Boolean(list.includes('owner') && r.owner_scoped && SESSION); assignee = Boolean(list.includes('assignee') && r.assignee && promoted(user)) }
    else return { fail: [403, 'forbidden', 'Your account cannot do this'] }
    bizRows = selfRows && list.includes(urole) && (verb === 'read' || verb === 'list') && !r.private && !hasPersonalData(r) // OWNER ROWS: on a NON-personal table (slots, classes, products) a listed self-signup role still READS the business's rows (staff / admin owned, or owner-less samples); a personal-data table (bookings with a phone) = its own rows only; never another customer's
  }
  const parts = [], args = []; let viaParent = false
  if (scoped && bizRows) { const sql = `SELECT id FROM users WHERE role IS NOT NULL AND role NOT IN (${[...SELF_ROLES].map(() => '?').join(', ')}) LIMIT 1000`; const biz = (await asSys(() => store.all(sql, [...SELF_ROLES]))).map((x) => Number(x.id)); parts.push(`(owner_id = ? OR owner_id IS NULL${biz.length ? ` OR owner_id IN (${biz.map(() => '?').join(', ')})` : ''})`); args.push(user.id, ...biz) } // OWNER ROWS (users read as the system: RLS shows a person only their own user row)
  else if (scoped) { parts.push('owner_id = ?'); args.push(user.id) }
  if (PARENT_SCOPE && scoped && user && depth < 2 && (verb === 'read' || verb === 'list') && typeof r.scope === 'string') { const pp = await parentPart(r, user, depth); if (pp) { parts.push(pp.sql); args.push(...pp.args); viaParent = true } } // PARENT SCOPE: OR-joined with the caller's own rows
  if (NULL_OWNER_STAFF && scoped && !bizRows && promoted(user) && (verb === 'read' || verb === 'list') && !r.private) parts.push('owner_id IS NULL') // NULL-OWNER STAFF (OR-joined with the own-rows part)
  if (assignee) { const t = byName[(r.fields || []).find((f) => f.name === r.assignee.field).ref]; parts.push(`${q(r.assignee.field)} IN (SELECT id FROM ${q(t.name)} WHERE lower(${q(r.assignee.email)}) = lower(?))`); args.push(String(user.email || '')) }
  if (who != null && !parts.length && !(Array.isArray(who) ? who : [who]).some((x) => x === 'any' || x === 'public' || x === effRole(user, Array.isArray(who) ? who : [who]))) return { fail: [403, 'forbidden', 'Your account cannot do this'] } /* fail closed: only owner / assignee rights, and neither applies */
  return { cond: parts.length ? `(${parts.join(' OR ')})` : null, args, viewer: await viewerOf(r, user), viaParent }
}
/** PARENT SCOPE: the SQL part (and its args) that matches R's rows whose referenced parent row the caller may READ under the parent's own rule, or null (no parent access, bad scope) */
/** EXPOSE OWNER: id -> display name for the other people's rows in ROWS, or null when this caller may not see owners */
async function ownerNames (r, viewer, rows) {
  if (!EXPOSE_OWNER || !Array.isArray(r.expose_owner) || !viewer || !r.expose_owner.includes(viewer.role)) return null
  const ids = [...new Set(rows.map((x) => x.owner_id).filter((x) => x != null && x !== viewer.id).map(Number))].filter(Number.isFinite).slice(0, 200); if (!ids.length) return new Map()
  const got = await asSys(() => store.all(`SELECT id, name FROM users WHERE id IN (${ids.map(() => '?').join(', ')})`, ids)); return new Map(got.map((x) => [Number(x.id), String(x.name || '').slice(0, 120)]))
}
async function parentPart (r, user, depth) {
  const m = PARENT_SCOPE_RX.exec(String(r.scope || '')); const f = m && (r.fields || []).find((x) => x.name === m[1] && x.type === 'ref'); const t = f && byName[f.ref]; if (!t || t === r) return null
  const psc = await accessScope(t, user, 'read', depth + 1); if (psc.fail) return null
  return { sql: `${q(f.name)} IN (SELECT id FROM ${q(t.name)}${psc.cond ? ` WHERE ${psc.cond}` : ''})`, args: psc.args }
}
/** ASSIGNEE IDENTITY (James AI 10-22): the runtime does not verify that a user owns their email (anyone can register any address), so "assignee" counts only for an account the
    owner PROMOTED -- any role but the self-signup default (an admin action through PATCH /api/auth/users/<id>) -- AND whose email is on the referenced row. A self-signup
    that registered a stylist's address first gets nothing of hers (the list / read / update / calendar / visible_to "assignee"). */
const promoted = (user) => Boolean(user && ROLES && user.role && user.role !== DEFAULT_ROLE)
/** the caller as a viewer of R's rows: role, id and (for "assignee") the ids of the referenced rows that carry their email */
async function viewerOf (r, user) {
  if (!user) return null
  let assigned = null
  if (r.assignee && promoted(user)) { const t = byName[(r.fields || []).find((f) => f.name === r.assignee.field).ref]; assigned = new Set((await store.all(`SELECT id FROM ${q(t.name)} WHERE lower(${q(r.assignee.email)}) = lower(?)`, [String(user.email || '')])).map((x) => x.id)) }
  return { id: user.id, role: user.role, assigned }
}
function canSee (r, f, row, viewer) {
  if (f.visible_to == null) return true; if (!viewer) return false
  const list = Array.isArray(f.visible_to) ? f.visible_to : [f.visible_to]
  return list.includes(viewer.role) || (list.includes('owner') && row.owner_id != null && row.owner_id === viewer.id) || (list.includes('assignee') && Boolean(viewer.assigned?.has(row[r.assignee?.field])))
}
/** a field the caller may search / filter / sort by: never one hidden from their ROLE (per-row visibility cannot be filtered on safely) */
const queryable = (r, n, viewer) => { const f = (r.fields || []).find((x) => x.name === n); if (!f) return false; if (f.visible_to == null) return true; const list = Array.isArray(f.visible_to) ? f.visible_to : [f.visible_to]; return Boolean(viewer && list.includes(viewer.role)) }
/** writes resource.computed into VALUES (create: cur = null; update: cur = the row before) -> null | {field, message} */
async function applyComputed (r, values, cur) {
  if (!r.computed) return null
  for (const [k, c] of Object.entries(r.computed)) {
    const [a, b] = String(c.plus_minutes).split('.'); const touched = !cur || [c.from, a].some((n) => Object.prototype.hasOwnProperty.call(values, n))
    if (!touched) { delete values[k]; continue }
    const m = { ...(cur || {}), ...values }; const start = m[c.from]
    if (start == null) { values[k] = null; continue }
    let minutes = null
    if (b == null) minutes = m[a]
    else if (m[a] != null) { const t = byName[(r.fields || []).find((f) => f.name === a).ref]; minutes = (await store.get(`SELECT ${q(b)} AS v FROM ${q(t.name)} WHERE id = ?`, [m[a]]))?.v ?? null }
    if (minutes == null || !Number.isFinite(Number(minutes)) || Number(minutes) < 0) { const f = (r.fields || []).find((x) => x.name === a); return { field: a, message: `${f ? label(f) : a} has no length to work out the end time` } }
    values[k] = new Date(Date.parse(start) + Number(minutes) * 60_000).toISOString()
  }
  return null
}
// ---- resource routes ----
async function resourceRoute (req, res, r, idPart, url) {
  const user = await currentUserAsync(req)
  const signedOutList = !user && idPart === undefined && (req.method === 'GET' || req.method === 'HEAD') // P19: answered with no rows, never a 401
  const signedOutSubmit = !user && idPart === undefined && req.method === 'POST' && publicCreate(r) // k87d
  const pubRead = PUBLISHED_PUBLIC_READ && !user && (req.method === 'GET' || req.method === 'HEAD') && Boolean(publishedCond(r)) // PUBLISHED PUBLIC READ: a signed-out GET of a resource with a published marker goes to accessScope (published rows only), even when the app requires sign-in
  if (SESSION && AUTH.required && !user && !signedOutList && !signedOutSubmit && !pubRead) return fail(res, 401, 'auth_required', 'Sign in first')
  if (SESSION && AUTH.required && signedOutList && !pubRead) return json(res, 200, { items: [], page: 1, page_size: 0, total: 0, auth_required: true })
  const verb = idPart === undefined ? (req.method === 'POST' ? 'create' : 'list') : ({ GET: 'read', PATCH: 'update', PUT: 'update', DELETE: 'delete' })[req.method]
  const sc = await accessScope(r, user, verb)
  // v2 (FIX_BOARD P19, Master-approved option A): a SIGNED-OUT list that needs sign-in answers 200 with NO rows and auth_required, not a 401 -- generated pages
  // fetch their lists on load before anyone signs in, and every 401 is a console error (the page "breaks"). No row ever leaks; a read by id, a write and every
  // other route keep the 401.
  if (sc.fail && sc.fail[0] === 401 && !user && verb === 'list' && (req.method === 'GET' || req.method === 'HEAD')) return json(res, 200, { items: [], page: 1, page_size: 0, total: 0, auth_required: true })
  if (sc.fail) return fail(res, ...sc.fail) // owner_scoped / roles / "owner" / v1g "assignee" (shared with the calendar)
  const viewer = sc.viewer
  if (req.method !== 'GET' && req.method !== 'HEAD' && crossSite(req)) return fail(res, 403, 'forbidden', 'Cross-site request refused')
  const own = sc.cond ? ` AND ${sc.cond}` : ''; const ownArg = sc.args
  const T = q(r.name)
  if (idPart === undefined) {
    if (req.method === 'GET') {
      const sp = url.searchParams; const L = r.list || {}
      const page = Math.max(1, parseInt(sp.get('page') || '1', 10) || 1); const size = Math.min(100, Math.max(1, parseInt(sp.get('page_size') || String(L.page_size || 20), 10) || 20))
      const where = ['1 = 1']; const args = []
      if (sc.cond) { where.push(sc.cond); args.push(...sc.args) }
      const text = (sp.get('q') || '').trim(); const searchable = (L.search || []).filter((n) => queryable(r, n, viewer)) /* v1g: never a field hidden from the caller's role */
      if (text && searchable.length) { where.push(`(${searchable.map((n) => `${q(n)} ${LIKE} ? ESCAPE '\\'`).join(' OR ')})`); const like = `%${text.replace(/[\\%_]/g, (c) => '\\' + c)}%`; for (const _ of searchable) args.push(like) }
      for (const n of L.filters || []) { const f = (r.fields || []).find((x) => x.name === n); if (f && sp.has(n) && queryable(r, n, viewer)) { where.push(`${q(n)} = ?`); const v = sp.get(n); args.push(['int', 'money', 'ref'].includes(f.type) ? Number(v) : f.type === 'bool' ? (v === 'true' ? 1 : 0) : v) } }
      const sortSpec = sp.get('sort') || L.sort || '-id'; const desc = sortSpec.startsWith('-'); const sf = sortSpec.replace(/^-/, '')
      const sortCol = ['id', 'created_at', 'updated_at'].includes(sf) || queryable(r, sf, viewer) ? sf : 'id'
      const rd = (fn) => (sc.viaParent ? asSys(fn) : fn()) // PARENT SCOPE: the OR-joined parent part is the access rule, the database's own-rows policy would hide the other person's rows
      const total = (await rd(() => store.get(`SELECT COUNT(*) AS n FROM ${T} WHERE ${where.join(' AND ')}`, args))).n
      const items = await rd(() => store.all(`SELECT * FROM ${T} WHERE ${where.join(' AND ')} ORDER BY ${q(sortCol)} ${desc ? 'DESC' : 'ASC'}, id ${desc ? 'DESC' : 'ASC'} LIMIT ? OFFSET ?`, [...args, size, (page - 1) * size]))
      const names = await ownerNames(r, viewer, items); return json(res, 200, { items: items.map((x) => out(r, x, viewer, names)), page, page_size: size, total })
    }
    if (req.method === 'POST') {
      let body = await readBody(req)
      if (sc.public) { // k87d: a signed-out submission
        if (crossSite(req)) return fail(res, 403, 'forbidden', 'Cross-site request refused')
        const ip = ipOf(req); if (ipOver(`pub:${r.name}:${ip}`, 20, 3_600_000) || ipOver(`pub:${r.name}:all`, 300, 3_600_000)) return fail(res, 429, 'rate_limited', 'Too many messages just now -- please try again later')
        ipNote(`pub:${r.name}:${ip}`, 3_600_000); ipNote(`pub:${r.name}:all`, 3_600_000)
        if (body && typeof body === 'object' && !(r.fields || []).some((f) => f.name === PUB_HONEYPOT)) { if (String(body[PUB_HONEYPOT] ?? '').trim()) return json(res, 201, withItem({ id: null })); delete body[PUB_HONEYPOT] }
      }
      const v = await validate(r, body, { partial: false, ownerId: user?.id, user }); if (v.errors) return fail(res, 400, 'validation', 'Check the highlighted fields', v.errors)
      { const cb = await applyComputed(r, v.values, null); if (cb) return fail(res, 400, 'validation', cb.message, { [cb.field]: cb.message }) } // v1g: the server writes computed values
      if (r.rules?.length) { // WRITE RULES: check + insert in one transaction
        const done = await inTxn(async () => { const bad = await breaksRule(r, v.values, null, user?.id ?? null, null); return bad ? { bad } : { id: await insertRow(r, v.values, user?.id ?? null) } })
        if (done.bad) return fail(res, done.bad.status, done.bad.code, done.bad.message, { [done.bad.field]: done.bad.message })
        if (sc.public) return json(res, 201, withItem({ id: done.id })) // k87d: a visitor sees nothing back but the id
        return json(res, 201, withItem(out(r, await asSys(() => store.get(`SELECT * FROM ${T} WHERE id = ?`, [done.id])), viewer))) // the row just written, answered as the runtime (out() still hides visible_to fields)
      }
      const id = await insertRow(r, v.values, user?.id ?? null); if (sc.public) return json(res, 201, withItem({ id })); return json(res, 201, withItem(out(r, await asSys(() => store.get(`SELECT * FROM ${T} WHERE id = ?`, [id])), viewer)))
    }
    return fail(res, 405, 'method_not_allowed', 'Use GET or POST')
  }
  const id = /^\d+$/.test(idPart) ? Number(idPart) : NaN; if (!Number.isSafeInteger(id)) return fail(res, 404, 'not_found', `No such ${r.label_one || r.name}`)
  const row = await (sc.viaParent && (req.method === 'GET' || req.method === 'HEAD') ? asSys : (fn) => fn())(() => store.get(`SELECT * FROM ${T} WHERE id = ?${own}`, [id, ...ownArg])); if (!row) return fail(res, 404, 'not_found', `No such ${r.label_one || r.name}`)
  if (req.method === 'GET') return json(res, 200, withItem(out(r, row, viewer, await ownerNames(r, viewer, [row]))))
  if (req.method === 'PATCH' || req.method === 'PUT') {
    const v = await validate(r, await readBody(req), { partial: req.method === 'PATCH', ownerId: user?.id, user }); if (v.errors) return fail(res, 400, 'validation', 'Check the highlighted fields', v.errors)
    { const cb = await applyComputed(r, v.values, row); if (cb) return fail(res, 400, 'validation', cb.message, { [cb.field]: cb.message }) } // v1g
    const cols = Object.keys(v.values)
    if (r.rules?.length && cols.length) { // WRITE RULES: the row as it will be, checked against the others (not itself), then written, in one transaction
      const bad = await inTxn(async () => { const cur = await store.get(`SELECT * FROM ${T} WHERE id = ?`, [id]); const b = await breaksRule(r, { ...cur, ...v.values }, cur, cur.owner_id ?? null, id); if (!b) await store.run(`UPDATE ${T} SET ${cols.map((c) => `${q(c)} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, [...Object.values(v.values), now(), id]); return b })
      if (bad) return fail(res, bad.status, bad.code, bad.message, { [bad.field]: bad.message })
    } else if (cols.length) await store.run(`UPDATE ${T} SET ${cols.map((c) => `${q(c)} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, [...Object.values(v.values), now(), id])
    return json(res, 200, withItem(out(r, await store.get(`SELECT * FROM ${T} WHERE id = ?`, [id]), viewer)))
  }
  if (req.method === 'DELETE') {
    try { await store.run(`DELETE FROM ${T} WHERE id = ?`, [id]) } catch (e) { if (/FOREIGN KEY/i.test(e.message)) return fail(res, 409, 'conflict', `This ${r.label_one || r.name} is still used by other records`); throw e }
    return json(res, 204, null)
  }
  return fail(res, 405, 'method_not_allowed', 'Use GET, PATCH or DELETE')
}

// ---- static files: the frontend (dist/ when built, else the project root); never backend/, dotfiles or the database ----
const STATIC_ROOT = existsSync(join(ROOT, 'dist', 'index.html')) ? join(ROOT, 'dist') : ROOT
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' }
function serveStatic (req, res, pathname) {
  let rel; try { rel = decodeURIComponent(pathname) } catch { return fail(res, 400, 'bad_request', 'Bad path') }
  const segs = rel.split('/').filter(Boolean)
  if (segs.some((s) => s.startsWith('.') || s === 'node_modules') || segs[0] === 'backend' || /\.(db|sqlite3?)(-journal|-wal|-shm)?$/i.test(rel)) return fail(res, 404, 'not_found', 'Not found')
  let file = join(STATIC_ROOT, ...segs)
  try { if (statSync(file).isDirectory()) file = join(file, 'index.html') } catch {}
  if (!existsSync(file)) { if (extname(rel)) return fail(res, 404, 'not_found', 'Not found'); file = join(STATIC_ROOT, 'index.html') } // an app route -> the app shell
  try { const real = realpathSync(file); const base = realpathSync(STATIC_ROOT); if (real !== base && !real.startsWith(base + sep)) return fail(res, 404, 'not_found', 'Not found') } catch { return fail(res, 404, 'not_found', 'Not found') }
  if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'method_not_allowed', 'GET only')
  res.writeHead(200, { 'Content-Type': MIME[extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' }); res.end(req.method === 'HEAD' ? undefined : readFileSync(file))
}

let custom = null
// SAFE MIGRATIONS FOR backend/routes.js (v1f, 10-22: HR f4429a7's second turn moved its tables into routes.js, which ran CREATE INDEX on employees(user_id) BEFORE its
// ALTER TABLE ADD COLUMN user_id -- on the first turn's existing database the app crashed at boot, and the preview said "server is not running"). routes.js gets migrate():
//   migrate({ tables: { employees: { columns: { name: 'TEXT NOT NULL DEFAULT ""', user_id: 'INTEGER' }, indexes: [['user_id'], ['name', 'user_id']] } } })
// for each table, in this order, idempotent, on a FRESH or an EXISTING database: CREATE TABLE IF NOT EXISTS (id + the columns), ADD every missing column, THEN each index
// (CREATE INDEX IF NOT EXISTS; an index on a column that does not exist is a plain error naming both, never a half-migrated db: one transaction). Returns {created, added, indexed}.
// v2: migrate stays SYNCHRONOUS on db (a v1 routes.js calls it at import and uses the tables on the next line); it runs before the server listens.
// ON POSTGRES (DATABASE_URL set) migrate() DOES NOTHING: every table is a resource in backend/api.json -- add it there (fields, owner_scoped, access), never here.
// D958 (founder 11-20, 'the host accepts the normal form'): a write / read-one answer carries the row at the TOP LEVEL as well as under item, so a page written either way works: res.id and res.item.id
const withItem = (item) => ({ ...(item && typeof item === 'object' ? item : {}), item })
const COLTYPE = /^(?:TEXT|INTEGER|REAL|NUMERIC|BLOB)(?:\s+NOT\s+NULL)?(?:\s+DEFAULT\s+(?:-?\d+(?:\.\d+)?|'[^']{0,200}'|"[^"]{0,200}"|NULL|CURRENT_TIMESTAMP))?$/i
// LD 212b: migrate() ON POSTGRES (APP_PG_MIGRATE, default on). It did NOTHING there (the line above), so an app whose routes.js makes its tables only through migrate()
// had no tables on the Postgres preview: every write 500'd and nothing was stored, while its own checks (SQLite) passed. Now the same contract on PG, through the async store
// (the path an app's own CREATE TABLE already takes there): CREATE TABLE IF NOT EXISTS, ADD COLUMN IF NOT EXISTS, CREATE INDEX IF NOT EXISTS; returns a PROMISE of {created, added, indexed}.
// The id: a model that DECLARES id as TEXT (it writes its own uuids) keeps id TEXT PRIMARY KEY; otherwise a sequence id (the SQLite path's INTEGER PRIMARY KEY AUTOINCREMENT).
// Types: TEXT / NUMERIC as given; INTEGER -> BIGINT (apps put Date.now() ms in INTEGER columns: 4-byte int overflows); REAL -> DOUBLE PRECISION; BLOB -> BYTEA; DEFAULT "x" -> DEFAULT 'x'.
const pgColType = (type) => String(type).trim().replace(/^INTEGER\b/i, 'BIGINT').replace(/^REAL\b/i, 'DOUBLE PRECISION').replace(/^BLOB\b/i, 'BYTEA').replace(/DEFAULT\s+"([^"]{0,200})"/i, (m, v) => `DEFAULT '${v.replace(/'/g, "''")}'`)
async function pgMigrate (tables) {
  if (!tables || typeof tables !== 'object') throw new Error('migrate({ tables: { name: { columns, indexes } } })')
  const out = { created: [], added: [], indexed: [] }
  for (const [t, spec] of Object.entries(tables)) {
    if (!IDENT.test(t) || ['users', 'sessions', '_migrations', '_audit', '_boot', '_setup_used', '_auth_tokens'].includes(t)) throw new Error(`migrate: bad table name ${JSON.stringify(t)}`)
    const idDecl = String(spec?.columns?.id ?? '').trim(); const cols = Object.entries(spec?.columns || {}).filter(([c]) => c !== 'id')
    for (const [c, type] of cols) { if (!IDENT.test(c)) throw new Error(`migrate: ${t}: bad column name ${JSON.stringify(c)}`); if (!COLTYPE.test(String(type).trim())) throw new Error(`migrate: ${t}.${c}: type must be TEXT / INTEGER / REAL / NUMERIC / BLOB [NOT NULL] [DEFAULT …]`) }
    const exists = Boolean(await asSys(() => store.get('SELECT 1 AS x FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ?', [t])))
    if (!exists) { await asSys(() => store.exec(`CREATE TABLE IF NOT EXISTS ${q(t)} (${/^TEXT\b/i.test(idDecl) ? 'id TEXT PRIMARY KEY' : 'id BIGSERIAL PRIMARY KEY'}${cols.map(([c, type]) => `, ${q(c)} ${pgColType(type)}`).join('')})`)); out.created.push(t) }
    for (const [c, type] of cols) { const r = await asSys(() => store.get('SELECT 1 AS x FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ? AND column_name = ?', [t, c])); if (!r) { await asSys(() => store.exec(`ALTER TABLE ${q(t)} ADD COLUMN IF NOT EXISTS ${q(c)} ${pgColType(String(type).trim().replace(/\s+NOT\s+NULL(?!\s+DEFAULT)/i, ''))}`)); out.added.push(`${t}.${c}`) } }
    for (const ix of Array.isArray(spec?.indexes) ? spec.indexes : []) {
      const cs = Array.isArray(ix) ? ix : [ix]; if (!cs.length || !cs.every((c) => IDENT.test(String(c)))) throw new Error(`migrate: ${t}: bad index ${JSON.stringify(ix)}`)
      for (const c of cs) if (c !== 'id' && !cols.some(([k]) => k === c)) throw new Error(`migrate: ${t}: the index on ${c} needs the column ${c} -- add it to columns first`)
      const name = `ix_${t}_${cs.join('_')}`.slice(0, 63); await asSys(() => store.exec(`CREATE INDEX IF NOT EXISTS ${q(name)} ON ${q(t)} (${cs.map(q).join(', ')})`)); out.indexed.push(name)
    }
  }
  return out
}
function migrate ({ tables } = {}) {
  if (PG && PG_MIGRATE) return pgMigrate(tables).catch((e) => { console.error(`migrate (postgres): ${e?.message ?? e}`); throw e }) // LD 212b
  if (PG) { if (!migrate.warned) { migrate.warned = true; console.warn('migrate() does nothing on Postgres: tables come from backend/api.json -- add the table there as a resource') } return { created: [], added: [], indexed: [], skipped: 'postgres' } } // k71: never a crash at boot (it threw, and the app never started)
  if (!tables || typeof tables !== 'object') throw new Error('migrate({ tables: { name: { columns, indexes } } })')
  const out = { created: [], added: [], indexed: [] }
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const [t, spec] of Object.entries(tables)) {
      if (!IDENT.test(t) || ['users', 'sessions', '_migrations', '_audit', '_boot', '_setup_used', '_auth_tokens'].includes(t)) throw new Error(`migrate: bad table name ${JSON.stringify(t)}`)
      const cols = Object.entries(spec?.columns || {}).filter(([c]) => c !== 'id') // D958: a model that lists id (the normal form) migrates: the runtime adds id INTEGER PRIMARY KEY AUTOINCREMENT itself, the entry is ignored
      for (const [c, type] of cols) { if (!IDENT.test(c)) throw new Error(`migrate: ${t}: bad column name ${JSON.stringify(c)}`); if (!COLTYPE.test(String(type).trim())) throw new Error(`migrate: ${t}.${c}: type must be TEXT / INTEGER / REAL / NUMERIC / BLOB [NOT NULL] [DEFAULT …]`) }
      const exists = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t))
      if (!exists) { db.exec(`CREATE TABLE ${q(t)} (id INTEGER PRIMARY KEY AUTOINCREMENT${cols.map(([c, type]) => `, ${q(c)} ${String(type).trim()}`).join('')})`); out.created.push(t) }
      const have = new Set(db.prepare(`PRAGMA table_info(${q(t)})`).all().map((x) => x.name))
      for (const [c, type] of cols) if (!have.has(c)) { db.exec(`ALTER TABLE ${q(t)} ADD COLUMN ${q(c)} ${String(type).trim().replace(/\s+NOT\s+NULL(?!\s+DEFAULT)/i, '')}`); have.add(c); out.added.push(`${t}.${c}`) } // NOT NULL without a DEFAULT cannot be added to existing rows: added nullable
      for (const ix of Array.isArray(spec?.indexes) ? spec.indexes : []) {
        const cs = Array.isArray(ix) ? ix : [ix]; if (!cs.length || !cs.every((c) => IDENT.test(String(c)))) throw new Error(`migrate: ${t}: bad index ${JSON.stringify(ix)}`)
        for (const c of cs) if (!have.has(c)) throw new Error(`migrate: ${t}: the index on ${c} needs the column ${c} -- add it to columns first`)
        const name = `ix_${t}_${cs.join('_')}`.slice(0, 63); db.exec(`CREATE INDEX IF NOT EXISTS ${q(name)} ON ${q(t)} (${cs.map(q).join(', ')})`); out.indexed.push(name)
      }
    }
    db.exec('COMMIT')
  } catch (e) { try { db.exec('ROLLBACK') } catch {} throw e }
  return out
}
if (existsSync(join(HERE, 'routes.js'))) custom = (await import(pathToFileURL(join(HERE, 'routes.js')).href)).default({ db: PG ? pgDb(store) : db, store, api, json, fail, readBody, currentUser, currentUserAsync, migrate })

// ---- T54 TAKE IT WITH YOU (Master 10-30; CODE_OWNER_EXPORT, default off = this route does not exist: the usual API 404) ----
// GET /api/_export: the app's OWNER leaves with everything in ONE .tgz, streamed and size-capped (APP_EXPORT_MAX_BYTES, default 100 MB of tar bytes):
//   <app>/                       the project code as it runs here (backend/server.js, api.json, migrations/, routes.js, pages, images, uploads ...)
//   <app>/backend/data.db        the rows of WHICHEVER store is live (SQLite or Postgres), ready to run: `node backend/server.js` (login sessions never)
//   <app>/.env.example           the NAMES of the keys the app uses -- never a value
//   <app>/tao1-export/README.md  how to run it (DATABASE_PATH), move to Postgres, what the password hashes are; data/<resource>.json + .csv,
//                                users.json + users.csv (ids, emails, scrypt hash + params), postgres_import.sql, MANIFEST.json
// WHO (anything else: 403): (a) the platform, header x-tao1-owner-export = APP_OWNER_EXPORT_KEY (PROCESS env only, never an app secret: the preview worker sets it
// at the backend's start and sends it only after the site's owner check); (b) a signed-in, non-demo ADMIN -- usersRoute's check (on a published app the owner's
// claimed admin seat). A non-roles app has no in-app owner: only (a).
// NO SECRET VALUE EVER LEAVES: every value of a key the app was given (TAO1_SECRET_NAMES, globalThis.tao1.secrets, and any env key that reads as a secret:
// *KEY*, *SECRET*, *TOKEN*, *PASS*, *_URL ...) is replaced by [redacted:NAME] in every text file and every row; a binary file holding one is left out (listed in
// MANIFEST.json). .env*, key files, .git, .tao1, node_modules, agent rule files and the live database files are never read.
const OWNER_EXPORT_ON = () => setting('APP_OWNER_EXPORT') === '1'
const EXPORT_MAX = () => { const n = Number(setting('APP_EXPORT_MAX_BYTES')); return Number.isFinite(n) && n > 0 ? n : 100_000_000 }
const EXPORT_SKIP_DIR = new Set(['.git', 'node_modules', '.tao1', '.anycode', '.codeblue', '.ckpt', '.claude', '.codex', '.cursor', '.vercel', '.kube', '.aws', '.docker', '.ssh', '.gnupg'])
const EXPORT_SKIP_FILE = /^(?:\.env.*|\.envrc|.*\.(?:pem|key|pfx|p12|p8|keystore|jks|tfvars)|.*\.tfstate(?:\..*)?|id_(?:rsa|ed25519|ecdsa|dsa).*|\.npmrc|\.pypirc|\.htpasswd|\.netrc|_netrc|\.pgpass|\.git-credentials|\.gitmodules|\.ds_store|anycode\.md|agents\.md|claude\.md|gemini\.md|\.cursorrules|\.clinerules|\.windsurfrules|\.aider.*|credentials\.json|secrets\.json|client_secret.*\.json|service[-_]?account.*\.json|gcp[-_]?key.*\.json)$/i
const EXPORT_DB_FILE = /(?:\.(?:db|sqlite\d?)(?:-wal|-shm|-journal)?|^data\.pg\.tgz(?:\.tmp)?)$/i // under backend/: the live store's own files (the export writes its own data.db)
const EXPORT_SECRETISH = /KEY|SECRET|TOKEN|PASS|PWD|AUTH|CREDENTIAL|PRIVATE|SIGNING|SALT|HASH|PEM|DSN|COOKIE|_URL$/i
const EXPORT_INTERNAL_NAME = /^(?:APP_PG_|APP_OWNER_EXPORT|APP_EXPORT_|APP_ADMIN_SETUP_|APP_PREVIEW$|APP_PUBLISHED$|APP_DB_FROM_PREVIEW$|APP_CLIENT_IP_HEADER$|APP_SAFE_SIGNUP|APP_OWNER_ROWS$|APP_ADMIN_SEES_ALL$|APP_NULL_OWNER_STAFF$|APP_SEED_TOLERANT$|TAO1_|JTAO_|NODE_|NPM_|PORT$|HOST$|HOSTNAME$|DATABASE_PATH$|PATH$|HOME$|TZ$|LANG$|PWD$)/i
let exportTimes = []
function exportSecrets () { // -> { vals: [[value, name]] longest first, names: Set } (values stay in this process; only names are written)
  const vals = new Map(); const names = new Set()
  const add = (k, v) => {
    if (typeof v !== 'string') return; const t = v.trim(); if (t.length >= 8) vals.set(t, k)
    try { const u = new URL(t); for (const x of [u.password, decodeURIComponent(u.password)]) if (x && x.length >= 8) vals.set(x, k) } catch {}
  }
  for (const n of String(process.env.TAO1_SECRET_NAMES || '').split(',')) if (/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(n.trim())) names.add(n.trim())
  for (const [k, v] of Object.entries(process.env)) if (names.has(k) || (EXPORT_SECRETISH.test(k) && !/^(?:OLD)?PWD$|^XAUTHORITY$/.test(k))) add(k, v)
  const s = globalThis.tao1?.secrets; let keys = []
  try { keys = typeof s?.keys === 'function' ? [...s.keys()] : typeof s?.list === 'function' ? [...s.list()] : s && typeof s === 'object' ? Object.keys(s) : [] } catch {}
  for (const k of keys) { if (typeof k !== 'string') continue; names.add(k); let v; try { v = typeof s.get === 'function' ? s.get(k) : s[k] } catch {} add(k, v) }
  for (const k of ['APP_PG_URL', 'APP_PG_CA_PEM', 'APP_ADMIN_SETUP_HASH', 'APP_OWNER_EXPORT_KEY']) add(k, setting(k)) // host secrets the store may not list
  return { vals: [...vals].sort((a, b) => b[0].length - a[0].length), names }
}
const exportScrubText = (s, sec, st) => { if (typeof s !== 'string' || !s) return s; for (const [v, k] of sec.vals) if (s.includes(v)) { s = s.split(v).join(`[redacted:${k}]`); st.redacted++ } return s }
function exportScrubBuf (buf, sec, st) { // text: values redacted; binary holding a value: null (left out)
  if (!sec.vals.some(([v]) => buf.includes(v))) return buf
  if (buf.includes(0)) return null
  return Buffer.from(exportScrubText(buf.toString('utf8'), sec, st), 'utf8')
}
function exportWalk (dir, rel, out, dbFile) {
  let ents; try { ents = readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const d of ents.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const r = rel ? `${rel}/${d.name}` : d.name; const full = join(dir, d.name)
    if (d.isSymbolicLink()) { out.leftOut.push(r); continue } // never followed
    if (d.isDirectory()) { if (!EXPORT_SKIP_DIR.has(d.name.toLowerCase())) exportWalk(full, r, out, dbFile); continue }
    if (!d.isFile() || EXPORT_SKIP_FILE.test(d.name) || full === dbFile || (r.startsWith('backend/') && EXPORT_DB_FILE.test(d.name))) continue
    if (out.files.length >= 20_000) { out.capped = true; return }
    let st; try { st = statSync(full) } catch { continue }
    out.files.push({ rel: r, full, size: st.size, mode: st.mode & 0o111 ? 0o755 : 0o644 })
  }
}
const exportNum = (v) => (typeof v === 'bigint' ? Number(v) : typeof v === 'string' && /^-?\d{1,15}$/.test(v) ? Number(v) : v)
function exportRow (row, r, sec, st) { // one stored row -> plain JSON values (Postgres bigint text -> numbers, bool -> true/false), secret values redacted
  const o = {}; const types = new Map((r?.fields || []).map((f) => [f.name, f.type]))
  for (const [k, v0] of Object.entries(row)) {
    let v = v0; const t = types.get(k)
    if (k === 'id' || k === 'owner_id' || ['int', 'money', 'ref'].includes(t)) v = exportNum(v)
    else if (t === 'bool') v = v == null ? null : v === true || v === 1 || v === '1' || v === 't' || v === 'true'
    else if (v instanceof Date) v = v.toISOString()
    else if (typeof v === 'bigint') v = Number(v)
    else if (v && typeof v === 'object' && !Buffer.isBuffer(v)) v = JSON.parse(exportScrubText(JSON.stringify(v), sec, st))
    o[k] = typeof v === 'string' ? exportScrubText(v, sec, st) : Buffer.isBuffer(v) ? v.toString('base64') : v
  }
  return o
}
async function exportRows (table) { // every row, 1000 at a time, as the runtime itself (app.sys on Postgres: row-level security lets the owner's export see every row)
  const out = []
  for (let off = 0; ; off += 1000) { const page = await asSys(() => store.all(`SELECT * FROM ${q(table)} ORDER BY id LIMIT ? OFFSET ?`, [1000, off])); out.push(...page); if (page.length < 1000) break }
  return out
}
const csvCell = (v) => { if (v == null) return ''; const s = typeof v === 'object' ? JSON.stringify(v) : String(v); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s }
function toCsv (rows, cols) { return [cols.map(csvCell).join(','), ...rows.map((row) => cols.map((c) => csvCell(row[c])).join(','))].join('\r\n') + '\r\n' }
const colsOfRows = (rows, first = []) => { const s = new Set(first); for (const row of rows) for (const k of Object.keys(row)) s.add(k); return [...s] }
const refOrder = () => { const done = []; const left = [...RES]; while (left.length) { const i = left.findIndex((r) => (r.fields || []).every((f) => f.type !== 'ref' || f.ref === r.name || done.includes(f.ref) || !RES.some((x) => x.name === f.ref))); done.push((i < 0 ? left.splice(0, 1) : left.splice(i, 1))[0].name) } return done }
const pgType = (f) => (['int', 'money', 'ref'].includes(f.type) ? 'bigint' : f.type === 'number' ? 'double precision' : f.type === 'bool' ? 'boolean' : 'text')
function exportPgSql (tables, usersCols) { // the schema + \copy lines, in an order the foreign keys accept
  const L = ['-- TAO-1 export: create the tables, then load the CSVs. Run from this folder: psql "$DATABASE_URL" -f postgres_import.sql', 'BEGIN;',
    'CREATE TABLE IF NOT EXISTS users (id bigint PRIMARY KEY, email text NOT NULL UNIQUE, name text, pw_hash text, role text, is_demo smallint NOT NULL DEFAULT 0, cal_key_hash text, created_at text NOT NULL);',
    `\\copy users (${usersCols.map(q).join(', ')}) FROM 'users.csv' WITH (FORMAT csv, HEADER true)`]
  for (const name of refOrder()) {
    const r = RES.find((x) => x.name === name); const cols = ['id bigint PRIMARY KEY', 'created_at text NOT NULL', 'updated_at text NOT NULL', ...(r.owner_scoped ? ['owner_id bigint REFERENCES users(id) ON DELETE CASCADE'] : [])]
    for (const f of r.fields || []) cols.push(`${q(f.name)} ${pgType(f)}${f.type === 'ref' && RES.some((x) => x.name === f.ref) ? ` REFERENCES ${q(f.ref)}(id)` : ''}`)
    L.push(`CREATE TABLE IF NOT EXISTS ${q(r.name)} (${cols.join(', ')});`)
    if (tables[name]?.rows.length) L.push(`\\copy ${q(r.name)} (${tables[name].cols.map(q).join(', ')}) FROM 'data/${name}.csv' WITH (FORMAT csv, HEADER true)`)
  }
  L.push('COMMIT;'); return L.join('\n') + '\n'
}
function exportSqlite (tables, users, migrations) { // a fresh data.db with the runtime's own tables, the rows inserted; null when no temp folder can be written
  for (const base of [tmpdir(), HERE]) {
    let dir = null
    try {
      dir = mkdtempSync(join(base, '.tao1-export-')); const f = join(dir, 'data.db'); const d = new DatabaseSync(f)
      d.exec(`PRAGMA journal_mode = DELETE;
CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT, pw_hash TEXT NOT NULL, created_at TEXT NOT NULL, role TEXT, is_demo INTEGER NOT NULL DEFAULT 0, cal_key_hash TEXT);
CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at TEXT NOT NULL);
CREATE TABLE _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
CREATE TABLE _audit (id INTEGER PRIMARY KEY, at TEXT NOT NULL, actor_id INTEGER, target_id INTEGER, action TEXT NOT NULL, from_role TEXT, to_role TEXT);
CREATE TABLE _setup_used (hash TEXT PRIMARY KEY, used_at TEXT NOT NULL, user_id INTEGER);
CREATE TABLE _boot (key TEXT PRIMARY KEY, value TEXT NOT NULL);`) // _boot.origin = 'export': never 'preview', so the first published boot wipes no account
      for (const r of RES) {
        const cols = ['id INTEGER PRIMARY KEY', 'created_at TEXT NOT NULL', 'updated_at TEXT NOT NULL', ...(r.owner_scoped ? ['owner_id INTEGER REFERENCES users(id) ON DELETE CASCADE'] : [])]
        for (const fl of r.fields || []) cols.push(`${q(fl.name)} ${sqlType(fl)}${fl.type === 'ref' ? ` REFERENCES ${q(fl.ref)}(id) ON DELETE RESTRICT` : ''}`)
        d.exec(`CREATE TABLE ${q(r.name)} (${cols.join(', ')})`)
      }
      const put = (t, rows) => {
        if (!rows.length) return; const have = new Set(d.prepare(`PRAGMA table_info(${q(t)})`).all().map((c) => c.name))
        for (const row of rows) {
          const cols = Object.keys(row).filter((c) => have.has(c)); if (!cols.length) continue
          d.prepare(`INSERT INTO ${q(t)} (${cols.map(q).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => { const v = row[c]; return v == null ? null : typeof v === 'boolean' ? (v ? 1 : 0) : typeof v === 'object' ? JSON.stringify(v) : v }))
        }
      }
      d.exec('BEGIN')
      put('users', users.map((u) => ({ ...u, pw_hash: u.pw_hash ?? '', is_demo: Number(u.is_demo) ? 1 : 0 }))); put('_migrations', migrations)
      for (const name of refOrder()) put(name, tables[name]?.rows || [])
      d.prepare("INSERT INTO _boot (key, value) VALUES ('origin', 'export')").run()
      d.exec('COMMIT'); d.close()
      return readFileSync(f)
    } catch { /* the next folder */ } finally { if (dir) try { rmSync(dir, { recursive: true, force: true }) } catch {} }
  }
  return null
}
// a .tar entry (ustar; a pax header for a path over 100 bytes)
const tarOct = (n, len) => n.toString(8).padStart(len - 1, '0') + '\0'
function tarHeader (name, size, mode = 0o644, type = '0', mtime = Math.floor(Date.now() / 1000)) {
  const h = Buffer.alloc(512)
  h.write(name, 0, 100, 'utf8'); h.write(tarOct(mode, 8), 100); h.write(tarOct(0, 8), 108); h.write(tarOct(0, 8), 116); h.write(tarOct(size, 12), 124); h.write(tarOct(mtime, 12), 136)
  h.fill(' ', 148, 156); h.write(type, 156); h.write('ustar\0', 257); h.write('00', 263)
  let sum = 0; for (const b of h) sum += b; h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
  return h
}
const tarPad = (n) => Buffer.alloc((512 - (n % 512)) % 512)
function tarEntry (name, data, mode = 0o644) {
  const out = []
  if (Buffer.byteLength(name) > 100) {
    const body = ` path=${name}\n`; let len = Buffer.byteLength(body) + 1; while (String(len).length + Buffer.byteLength(body) !== len) len = String(len).length + Buffer.byteLength(body)
    const rec = Buffer.from(`${len}${body}`, 'utf8'); out.push(tarHeader('PaxHeader/' + createHash('sha1').update(name).digest('hex').slice(0, 40), rec.length, 0o644, 'x'), rec, tarPad(rec.length))
  }
  out.push(tarHeader(Buffer.byteLength(name) > 100 ? name.slice(-90).replace(/^[^/]*\//, '') : name, data.length, mode), data, tarPad(data.length))
  return out
}
async function exportOwner (req) { // -> { via } or null
  const key = process.env.APP_OWNER_EXPORT_KEY; const got = req.headers['x-tao1-owner-export']
  if (typeof key === 'string' && key.length >= 32 && typeof got === 'string' && got && timingSafeEqual(createHash('sha256').update(key).digest(), createHash('sha256').update(got).digest())) return { via: 'platform' }
  if (!SESSION || !ROLES) return null
  const me = await currentUserAsync(req); if (!me || me.role !== 'admin') return null // usersRoute's check
  const u = await asSys(() => store.get('SELECT is_demo FROM users WHERE id = ?', [me.id])); return u && !Number(u.is_demo) ? { via: 'admin', user_id: me.id } : null
}
async function exportRoute (req, res) {
  if (!OWNER_EXPORT_ON()) return fail(res, 404, 'not_found', 'No such API route')
  if (req.method !== 'GET') return fail(res, 405, 'method_not_allowed', 'Use GET')
  if (crossSite(req)) return fail(res, 403, 'forbidden', 'Cross-site request refused')
  const who = await exportOwner(req); if (!who) return fail(res, 403, 'forbidden', 'Only the app owner can download everything')
  exportTimes = exportTimes.filter((t) => Date.now() - t < 600_000); if (exportTimes.length >= 6) return fail(res, 429, 'rate_limited', 'Too many downloads; try again in 10 minutes'); exportTimes.push(Date.now())
  const t0 = Date.now(); const MAX = EXPORT_MAX(); const st = { redacted: 0 }; const sec = exportSecrets()
  const slug = String(api.name || 'app').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'app'
  // 1. what will go (before a byte is sent: a failure here is a plain error, an archive over the cap is a 413)
  const walk = { files: [], leftOut: [], capped: false }; exportWalk(ROOT, '', walk, resolve(process.env.DATABASE_PATH || join(HERE, 'data.db')))
  let total = walk.files.reduce((n, f) => n + f.size + 1024, 0)
  if (total > MAX) return fail(res, 413, 'too_large', 'This app is too large to download in one file')
  const tables = {}
  for (const r of RES) { const rows = (await exportRows(r.name)).map((row) => exportRow(row, r, sec, st)); tables[r.name] = { rows, cols: colsOfRows(rows, ['id', 'created_at', 'updated_at']) } }
  const users0 = SESSION ? (await asSys(() => store.all('SELECT id, email, name, role, is_demo, created_at, pw_hash, cal_key_hash FROM users ORDER BY id'))).map((u) => exportRow(u, null, sec, st)) : []
  // HASHES OPT-IN (Master 10-30, kits3): password / calendar-key hashes leave ONLY with ?include_password_hashes=1 (owner-only route); default = no hash anywhere in the archive
  // (users.json / .csv, the rebuilt data.db, postgres_import.sql) and the README says every user sets a new password after the move
  const withHashes = /(?:^|[?&])include_password_hashes=1(?:&|$)/.test(String(req.url || '').split('?')[1] ? '?' + String(req.url).split('?')[1] : '')
  const users = withHashes ? users0 : users0.map((u) => ({ ...u, pw_hash: null, cal_key_hash: null }))
  const migrations = PG ? [] : await store.all('SELECT name, applied_at FROM _migrations ORDER BY name')
  const userOut = users.map((u) => { const [k, N, r, p, salt, h] = String(u.pw_hash || '').split('$'); return { id: u.id, email: u.email, name: u.name ?? null, role: u.role ?? null, is_demo: Boolean(Number(u.is_demo)), created_at: u.created_at, password: k === 'scrypt' ? { algorithm: 'scrypt', N: Number(N), r: Number(r), p: Number(p), key_length: Buffer.from(h || '', 'base64').length, salt_base64: salt, hash_base64: h, stored: u.pw_hash } : null } })
  const usersCols = ['id', 'email', 'name', 'role', 'is_demo', 'created_at', 'pw_hash']
  const db = exportSqlite(tables, users, migrations)
  // the key NAMES the app uses: given to it, or read in its code ({{secret:NAME}}, process.env.NAME, tao1.secrets.NAME)
  const names = new Set([...sec.names].filter((n) => !EXPORT_INTERNAL_NAME.test(n)))
  for (const f of walk.files) {
    if (f.size > 2_000_000 || !/\.(?:m?js|cjs|ts|json|html?|md|txt|py|sh|ya?ml|toml)$/i.test(f.rel)) continue
    let t = ''; try { t = readFileSync(f.full, 'utf8') } catch { continue }
    for (const m of t.matchAll(/\{\{\s*secret:([A-Za-z_][A-Za-z0-9_]{0,63})\s*\}\}|process\.env\.([A-Z_][A-Z0-9_]{1,63})|process\.env\[['"]([A-Z_][A-Z0-9_]{1,63})['"]\]|tao1\.secrets(?:\.get\(\s*['"]|\[['"]|\.)([A-Za-z_][A-Za-z0-9_]{0,63})/g)) { const n = m[1] || m[2] || m[3] || m[4]; if (n && n !== 'get' && !EXPORT_INTERNAL_NAME.test(n)) names.add(n) }
  }
  const envExample = ['# The keys this app uses. Values are never exported: set each one in your new host\'s environment.', ...[...names].sort().map((n) => `${n}=`)].join('\n') + '\n'
  const readme = exportReadme({ slug, tables, users: userOut, hasDb: Boolean(db), leftOut: walk.leftOut, withHashes })
  const manifest = { app: api.name || null, exported_at: new Date().toISOString(), store: PG ? 'postgres' : 'sqlite', resources: Object.fromEntries(Object.entries(tables).map(([k, v]) => [k, v.rows.length])), users: users.length, files: walk.files.length, data_db: Boolean(db), left_out: walk.leftOut, files_capped: walk.capped, secret_names: [...names].sort() }
  const extra = [
    ['backend/data.db', db], ['.env.example', Buffer.from(envExample)], ['tao1-export/README.md', Buffer.from(readme)],
    ['tao1-export/users.json', Buffer.from(JSON.stringify(userOut, null, 2) + '\n')], ['tao1-export/users.csv', Buffer.from(toCsv(users.map((u) => ({ ...u, is_demo: Number(u.is_demo) ? 1 : 0 })), usersCols))],
    ['tao1-export/postgres_import.sql', Buffer.from(exportPgSql(tables, usersCols))],
    ...Object.entries(tables).flatMap(([n, t]) => [[`tao1-export/data/${n}.json`, Buffer.from(JSON.stringify(t.rows, null, 2) + '\n')], [`tao1-export/data/${n}.csv`, Buffer.from(toCsv(t.rows, t.cols))]])
  ].filter(([, b]) => b)
  if (!walk.files.some((f) => f.rel.toLowerCase() === 'readme.md')) extra.push(['README.md', Buffer.from(readme)])
  total += extra.reduce((n, [, b]) => n + b.length + 1024, 0)
  if (total > MAX) return fail(res, 413, 'too_large', 'This app is too large to download in one file')
  // 2. the archive, streamed (code files read one at a time; the cap counts every tar byte again as it goes)
  res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Disposition': `attachment; filename="${slug}-export.tgz"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  const gz = createGzip(); gz.pipe(res); let raw = 0; let closed = false; res.once('close', () => { closed = true; gz.unpipe(res); gz.destroy() })
  const send = async (chunks) => { for (const c of chunks) { if (closed) throw new Error('closed'); raw += c.length; if (raw > MAX + 1_000_000) throw new Error('over_cap'); if (!gz.write(c)) await new Promise((r) => { gz.once('drain', r); res.once('close', r) }) } }
  let outcome = 'ok'
  try {
    for (const f of walk.files) {
      let b; try { b = readFileSync(f.full) } catch { continue }
      const s = exportScrubBuf(b, sec, st); if (!s) { manifest.left_out.push(f.rel); continue }
      await send(tarEntry(`${slug}/${f.rel}`, s, f.mode))
    }
    for (const [p, b] of extra) { const s = exportScrubBuf(b, sec, st); if (s) await send(tarEntry(`${slug}/${p}`, s)) }
    manifest.redacted = st.redacted
    await send(tarEntry(`${slug}/tao1-export/MANIFEST.json`, Buffer.from(JSON.stringify(manifest, null, 2) + '\n')))
    await send([Buffer.alloc(1024)]); gz.end()
  } catch (e) { outcome = e.message === 'closed' ? 'client_closed' : e.message === 'over_cap' ? 'over_cap' : 'error'; gz.destroy(); res.destroy() }
  console.log(JSON.stringify({ event: 'owner_export', outcome, via: who.via, store: PG ? 'postgres' : 'sqlite', resources: RES.length, rows: Object.values(tables).reduce((n, t) => n + t.rows.length, 0), users: users.length, files: walk.files.length, left_out: manifest.left_out.length, redacted: st.redacted, tar_bytes: raw, ms: Date.now() - t0 }))
}
function exportReadme ({ slug, tables, users, hasDb, leftOut, withHashes = true }) {
  const res = Object.entries(tables).map(([n, t]) => `- \`tao1-export/data/${n}.json\` and \`${n}.csv\`: ${t.rows.length} row${t.rows.length === 1 ? '' : 's'}`).join('\n') || '- (this app keeps no records)'
  return `# ${api.name || slug}: everything, ready to take with you

Exported ${new Date().toISOString().slice(0, 10)} from TAO-1. This folder is your whole app: the code, every record, your users' accounts and the names of the keys it uses. It is yours to run anywhere.

## Run it

You need Node.js 22 or newer. There is nothing to install.

    node backend/server.js

It opens on http://127.0.0.1:3000. Set \`PORT\` to use another port and \`HOST=0.0.0.0\` to let other machines reach it.
${hasDb ? 'Your data is already in `backend/data.db`.' : 'The ready-to-run database could not be written on the server this time: load your data from the files below.'} To keep the database somewhere else, move the file and set \`DATABASE_PATH\`:

    DATABASE_PATH=/var/data/${slug}.db node backend/server.js

Back up that one file and you have backed up everything.

## Keys

\`.env.example\` lists the names of the keys this app uses. Their values were never exported. Set each one in your new host's environment before you start the app.

## Your users

\`tao1-export/users.json\` (and \`users.csv\`) list ${users.length} account${users.length === 1 ? '' : 's'}: ${withHashes ? 'id, email, name, role and the password hash. Nobody\'s password is in this folder, only a hash of it.' : 'id, email, name and role. Password hashes are not included, so every user sets a new password after the move.'}

${withHashes ? `The hashes are scrypt, stored as \`scrypt$N$r$p$salt$hash\` with N=16384, r=8, p=1, a 32-byte key, and base64 salt and hash. They keep working when you run this app anywhere, because \`backend/data.db\` carries them: your users sign in with the same passwords. Any other system that can check scrypt with these settings can use them too (in Node: \`crypto.scryptSync(password, Buffer.from(salt, 'base64'), 32, { N, r, p })\`, then compare with the hash). A system that cannot check scrypt (one that only takes bcrypt, for example) cannot use them: there, your users would need to reset their passwords.` : ''}

Sign-ins are not exported, so everyone signs in once more on the new host.

## Your data

${res}

Each \`.json\` file is the full list of that kind of record. Each \`.csv\` opens in a spreadsheet. The CSV files hold exactly what people typed into your app, so open them with care if your app takes text from strangers: a cell starting with = can act as a formula in some spreadsheet programs.

## Move to Postgres

    cd tao1-export
    psql "$DATABASE_URL" -f postgres_import.sql

This creates one table per kind of record plus \`users\`, and loads every CSV. The app in this folder runs on its own SQLite file, so you only need this step if you want your data in Postgres.

## Files

Your pages, images and any files your app keeps in its folder are here as they were.${leftOut.length ? ` A few items were links to other places and were left out: ${leftOut.slice(0, 20).join(', ')}.` : ''} \`tao1-export/MANIFEST.json\` lists what this download holds.
`
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Referrer-Policy', 'no-referrer') // the admin claim link carries its token in the fragment; no page of the app ever sends a Referer
  const url = new URL(req.url, 'http://x'); const p = url.pathname.replace(/\/+$/, '') || '/'
  try {
    if (p === '/api/health') { const dbOk = await store.healthy(); return json(res, 200, { ok: true, db: dbOk, name: api.name || null, version: api.version || 1, ...(SESSION && AUTH.demo?.email ? { demo: !PUBLISHED } : {}), ...(MANIFEST_WARNINGS.length ? { manifest_warnings: MANIFEST_WARNINGS.slice(0, 20) } : {}), ...(SEED_SKIPPED.length ? { seed_skipped: SEED_SKIPPED.slice(0, 50) } : {}), ...(RES.some((r) => r.rules?.length) ? { rules: true } : {}), ...(IMPLIED_ROLES ? { implied_roles: true } : {}), ...(SIGNUP_FLOOR ? { signup_row_floor: true } : {}), ...(SAFE_DEFAULT_ACCESS ? { safe_default_access: true } : {}), ...(ROLES && dbOk ? { admin_claimed: (await adminCount()) > 0 } : {}) }) } // ROLES: the owner's panel reads "Admin claimed" from the app itself, never from the platform's belief; skipped when the db itself is unhealthy -- never block the fast path behind the slow RLS query it exists to avoid
    if (p === '/api/_demo') { // v2: the PREVIEW's demo login for the page's "try the demo" button; published (fail closed), no sign-in or no demo = the usual API 404
      if (req.method === 'GET' && !PUBLISHED && SESSION && AUTH.demo?.email && AUTH.demo?.password) {
        const rank = (role) => (role === 'staff' ? 0 : role === DEFAULT_ROLE ? 2 : 1) // staff first, the default role last (the kit's "View as" order is its own)
        const accounts = (await store.all('SELECT email, name, role FROM users WHERE is_demo = 1 ORDER BY id')).filter((u) => u.email === AUTH.demo.email.toLowerCase() || u.email === AUTH.demo.email || (ROLES && u.email === demoEmailFor(u.role)))
          .map((u) => ({ role: ROLES ? u.role : null, email: u.email, password: AUTH.demo.password, name: u.name })).sort((a, b) => rank(a.role) - rank(b.role))
        res.setHeader('Cache-Control', 'no-store')
        return json(res, 200, { email: AUTH.demo.email, password: AUTH.demo.password, name: AUTH.demo.name || 'Demo User', accounts })
      }
      return fail(res, 404, 'not_found', 'No such API route')
    }
    if (p === '/api/_meta' && req.method === 'GET') return json(res, 200, { resources: RES.filter((r) => r.rules?.length).map((r) => ({ name: r.name, path: r.path, rules: r.rules.map(({ type, start, end, field, fields, scope, days, hours, tz, before, after, grace_min }) => ({ type, start, end, field, fields, scope, days, hours, tz, before, after, grace_min })) })) }) // the page pre-checks with these; the server's check is the law
    if (p === '/api/_export' && OWNER_EXPORT_ON()) return await exportRoute(req, res) // T54 TAKE IT WITH YOU (off = the route does not exist, today's answer)
    if (p.startsWith('/api/auth/')) return await authRoute(req, res, p.slice('/api/auth/'.length))
    const person = PG && p.startsWith('/api') ? await currentUserAsync(req) : null // (static files need no one) // pg: the data paths below run with this person's claims (row-level security); SQLite: no-op
    const as = (fn) => (PG ? asPerson(person, fn) : fn())
    for (const r of RES) if (r.calendar && p === r.path + '.ics') return await asSys(() => icsRoute(req, res, r, url)) // CALENDAR FEED (a subscribe key is not a session: the runtime checks it, then reads as itself)
    for (const r of RES) { if (p === r.path) return await as(() => resourceRoute(req, res, r, undefined, url)); if (p.startsWith(r.path + '/') && !p.slice(r.path.length + 1).includes('/')) return await as(() => resourceRoute(req, res, r, p.slice(r.path.length + 1), url)) }
    if (custom) { // v2 (design's chaos run e8f9dfb0: a signed-out GET /api/loyalty/me answered 500): a routes.js route that THROWS on a signed-out request (me.id on a null
      // user) answers 401 auth_required, never 500 -- the person is simply not signed in. A signed-in throw stays a 500 (a real bug, logged).
      let handled = false
      try { handled = await as(() => custom(req, res, url)) } catch (e) {
        if (!e?.status && !res.headersSent && SESSION && p.startsWith('/api/') && !(await currentUserAsync(req).catch(() => null))) { console.error(`routes.js threw on a signed-out ${req.method} ${p}: ${e?.message ?? e}`)
          // HONEST ERROR (kits3 11-20): 'Sign in first' only for what a missing person causes (reading a property of null / undefined: me.id on no user); a database refusal or any other failure is a SAVE failure, never a sign-in request (waitlist / newsletter / guestbook visitors were told 'Sign in first' while the database refused the write)
          if (/Cannot read propert(?:y|ies) of (?:null|undefined)|is not (?:iterable|a function)|null|undefined/i.test(String(e?.message ?? '')) && e instanceof TypeError) return fail(res, 401, 'auth_required', 'Sign in first')
          return fail(res, 500, 'save_failed', 'We could not save that. Please try again in a moment.') }
        throw e
      }
      if (handled) return
    }
    if (p === '/api' || p.startsWith('/api/')) return fail(res, 404, 'not_found', 'No such API route')
    return serveStatic(req, res, p)
  } catch (e) {
    if (e.status) return fail(res, e.status, e.status === 413 ? 'too_large' : 'bad_request', e.message)
    console.error(e); if (!res.headersSent) fail(res, 500, 'internal', 'Something went wrong on the server')
  }
})
const port = Number(process.env.PORT) || 3000
server.listen(port, process.env.HOST || '127.0.0.1', () => console.log(`${api.name || 'app'}: http://${process.env.HOST || '127.0.0.1'}:${port}/ (api: ${RES.map((r) => r.path).join(', ') || 'none'})`))
