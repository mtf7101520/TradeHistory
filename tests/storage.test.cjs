'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');
const HTML = process.env.TRADE_HTML || path.resolve(__dirname, '../交易分析.html');
const source = fs.readFileSync(HTML, 'utf8');
const script = [...source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]).find(s => s.includes('createApp({'));
const KEY = 'trading_records_archive';
const OLD = 'trading_records';
const BACKUPS = 'trading_records_backups';
const record = (id, date = '2026-11-01') => ({ id, date, stock: 'TEST', stockName: 'fixture', type: 'buy', quantity: 100, price: 10, profit: 0, notes: '', failureReason: '' });
const seed = () => ({ '2026-11': [record('old-1'), record('old-2')] });
function storage(initial = {}) {
    const values = new Map(Object.entries(initial));
    let queue = Promise.resolve();
    return {
        values, failWriteKey: null, failReadOnceKey: null, discardWriteKey: null,
        locks: { request(name, options, run) {
            const callback = run || options;
            const work = queue.then(() => callback({ name }));
            queue = work.catch(() => {});
            return work;
        }},
        getItem(key) {
            if (this.failReadOnceKey === key) { this.failReadOnceKey = null; throw new Error('Injected read failure'); }
            return values.get(key) ?? null;
        },
        setItem(key, value) {
            if (this.failWriteKey === key) { const e = new Error('Injected storage full'); e.name = 'QuotaExceededError'; throw e; }
            if (this.discardWriteKey !== key) values.set(key, String(value));
        },
        removeItem(key) { values.delete(key); }
    };
}
async function client(store = storage(), config = {}) {
    let options;
    const events = [];
    const message = o => events.push({ level: o.type, text: o.message });
    for (const level of ['success', 'error', 'warning', 'info']) message[level] = text => events.push({ level, text });
    const sandbox = {
        Vue: { createApp(value) { options = value; return { use() { return this; }, mount() {} }; }},
        ElementPlus: { ElMessage: message, ElMessageBox: { confirm: async () => config.confirm !== false ? true : Promise.reject('cancel') }},
        localStorage: store,
        navigator: { locks: store.locks },
        crypto: { randomUUID },
        window: { addEventListener() {}, removeEventListener() {} },
        console: { error() {}, warn() {} },
        alert: text => events.push({ level: 'alert', text }),
        confirm: () => config.confirm !== false,
        Blob, URL, AbortSignal, fetch: config.fetch
    };
    sandbox.FileReader = class {
        constructor() { sandbox.reader = this; }
        readAsText(file) { this.result = file.text; this.done = Promise.resolve().then(() => { if (config.beforeFileLoad) config.beforeFileLoad(); return this.onload(); }); }
    };
    vm.runInNewContext(script, sandbox, { filename: HTML });
    const app = options.data();
    app.$nextTick = () => {};
    for (const [key, fn] of Object.entries(options.methods)) app[key] = fn.bind(app);
    for (const [key, fn] of Object.entries(options.computed)) Object.defineProperty(app, key, { get: fn.bind(app) });
    await options.created.call(app);
    return { app, store, events, sandbox };
}
const raw = store => store.getItem(KEY);
const ids = store => { const doc = JSON.parse(raw(store) || '{}'); return Object.values(doc.trades || doc).flat().map(t => t.id); };
const visibleIds = app => Object.values(app.trades).flat().map(t => t.id);
const successes = c => c.events.filter(e => e.level === 'success' || (e.level === 'alert' && /导入成功/.test(e.text)));
async function add(c, id = 'new', date = '2026-11-12') {
    c.app.newTrade = record(id, date);
    c.app.dialogVisible = true;
    await c.app.saveTrade();
}
async function importData(c, data) {
    const event = { target: { files: [{ type: 'application/json', text: JSON.stringify(data) }], value: 'fixture.json' }};
    await c.app.handleImportFile(event);
    if (c.sandbox.reader) await c.sandbox.reader.done;
    return event;
}

test('normal add survives reload and preserves the previous records', async () => {
    const store = storage({ [KEY]: JSON.stringify(seed()) });
    const c = await client(store);
    await add(c);
    assert.deepEqual(ids(store), ['old-1', 'old-2', 'new']);
    assert.deepEqual([...visibleIds((await client(store)).app)], ids(store));
    assert.equal(successes(c).length, 1);
});
test('a stale empty page cannot replace the newer ledger', async () => {
    const store = storage();
    const stale = await client(store);
    const other = await client(store);
    await add(other, 'from-other');
    const before = raw(store);
    await add(stale, 'from-stale');
    assert.equal(raw(store), before);
    assert.equal(stale.app.newTrade.id, 'from-stale');
    assert.equal(stale.app.dialogVisible, true);
    assert.equal(successes(stale).length, 0);
});
test('concurrent saves are serialized and the loser keeps its draft', async () => {
    const store = storage({ [KEY]: JSON.stringify(seed()) });
    const a = await client(store), b = await client(store);
    await Promise.all([add(a, 'a'), add(b, 'b')]);
    assert.equal(ids(store).length, 3);
    assert.equal(ids(store).filter(id => id === 'a' || id === 'b').length, 1);
    const loser = a.app.dialogVisible ? a : b;
    assert.equal(successes(loser).length, 0);
    assert.ok(loser.app.newTrade.id);
});
test('transient read failure blocks add without overwriting valid data', async () => {
    const original = JSON.stringify(seed());
    const store = storage({ [KEY]: original }); store.failReadOnceKey = KEY;
    const c = await client(store);
    await add(c);
    assert.equal(raw(store), original);
    assert.equal(successes(c).length, 0);
    assert.equal(c.app.storageReady, false);
});
test('malformed JSON remains byte for byte intact after attempted add', async () => {
    const original = JSON.stringify(seed()).slice(0, -1);
    const store = storage({ [KEY]: original }), c = await client(store);
    await add(c);
    assert.equal(raw(store), original);
    assert.equal(c.app.storageReady, false);
});
test('invalid month buckets are not silently discarded', async () => {
    const original = JSON.stringify({ '2026-11': { records: seed()['2026-11'] } });
    const store = storage({ [KEY]: original }), c = await client(store);
    await add(c);
    assert.equal(raw(store), original);
    assert.equal(c.app.storageReady, false);
});
test('record date and month mismatch blocks destructive normalization', async () => {
    const original = JSON.stringify({ '2026-10': [record('x', '2026-11-01')] });
    const store = storage({ [KEY]: original }), c = await client(store);
    await add(c);
    assert.equal(raw(store), original);
});
test('failed primary write keeps committed memory and unsaved input', async () => {
    const store = storage({ [KEY]: JSON.stringify(seed()) }), c = await client(store);
    store.failWriteKey = KEY;
    await add(c);
    assert.deepEqual(ids(store), ['old-1', 'old-2']);
    assert.deepEqual([...visibleIds(c.app)], ['old-1', 'old-2']);
    assert.equal(c.app.newTrade.id, 'new');
    assert.equal(c.app.dialogVisible, true);
    assert.equal(successes(c).length, 0);
});
test('failed snapshot write aborts the primary write', async () => {
    const store = storage({ [KEY]: JSON.stringify(seed()) }), c = await client(store);
    store.failWriteKey = BACKUPS;
    await add(c);
    assert.deepEqual(ids(store), ['old-1', 'old-2']);
    assert.equal(successes(c).length, 0);
});
test('silent primary write failure is detected by readback', async () => {
    const store = storage({ [KEY]: JSON.stringify(seed()) }), c = await client(store);
    store.discardWriteKey = KEY;
    await add(c);
    assert.deepEqual(ids(store), ['old-1', 'old-2']);
    assert.equal(c.app.dialogVisible, true);
    assert.equal(successes(c).length, 0);
});
test('legacy migration failure preserves its only original copy', async () => {
    const original = JSON.stringify(seed()['2026-11']);
    const store = storage({ [OLD]: original }); store.failWriteKey = KEY;
    const c = await client(store);
    assert.equal(store.getItem(OLD), original);
    assert.equal(raw(store), null);
    const reopen = await client(store);
    assert.equal(visibleIds(reopen.app).length, 2);
    assert.equal(c.app.storageReady, false);
});
test('successful legacy migration retains legacy and a historical snapshot', async () => {
    const original = JSON.stringify(seed()['2026-11']);
    const store = storage({ [OLD]: original });
    await client(store);
    assert.deepEqual(ids(store), ['old-1', 'old-2']);
    assert.equal(store.getItem(OLD), original);
    assert.equal(JSON.parse(store.getItem(BACKUPS))[0].raw, original);
});
test('editing a record across months preserves every unrelated record', async () => {
    const store = storage({ [KEY]: JSON.stringify(seed()) }), c = await client(store);
    c.app.editTrade(c.app.trades['2026-11'][0]);
    c.app.newTrade.date = '2026-12-01';
    await c.app.saveTrade();
    assert.deepEqual(ids(store).sort(), ['old-1', 'old-2']);
    assert.equal(JSON.parse(raw(store))['2026-12'][0].id, 'old-1');
});
test('failed edit leaves the original month and original record intact', async () => {
    const before = JSON.stringify(seed()), store = storage({ [KEY]: before }), c = await client(store);
    c.app.editTrade(c.app.trades['2026-11'][0]);
    c.app.newTrade.date = '2026-12-01';
    store.failWriteKey = KEY;
    await c.app.saveTrade();
    assert.equal(raw(store), before);
    assert.equal(c.app.trades['2026-11'].length, 2);
    assert.equal(c.app.isEditing, true);
});
test('delete changes the ledger only when it persists', async () => {
    const store = storage({ [KEY]: JSON.stringify(seed()) }), c = await client(store);
    store.failWriteKey = KEY;
    await c.app.deleteTrade(c.app.trades['2026-11'][0]);
    assert.deepEqual(ids(store), ['old-1', 'old-2']);
    assert.equal(visibleIds(c.app).length, 2);
    assert.equal(successes(c).length, 0);
    store.failWriteKey = null;
    await c.app.deleteTrade(c.app.trades['2026-11'][0]);
    assert.deepEqual(ids(store), ['old-2']);
});
test('cancelled deletion performs no write', async () => {
    const original = JSON.stringify(seed()), store = storage({ [KEY]: original }), c = await client(store, { confirm: false });
    await c.app.deleteTrade(c.app.trades['2026-11'][0]);
    assert.equal(raw(store), original);
    assert.equal(store.getItem(BACKUPS), null);
});
test('empty import cannot erase a nonempty ledger', async () => {
    const before = JSON.stringify(seed()), store = storage({ [KEY]: before }), c = await client(store);
    await importData(c, { '2026-11': [] });
    assert.equal(raw(store), before);
    assert.equal(successes(c).length, 0);
});
test('failed import preserves displayed records as well as storage', async () => {
    const store = storage({ [KEY]: JSON.stringify(seed()) }), c = await client(store);
    store.failWriteKey = KEY;
    await importData(c, { '2026-12': [record('imported', '2026-12-01')] });
    assert.deepEqual(ids(store), ['old-1', 'old-2']);
    assert.deepEqual([...visibleIds(c.app)], ['old-1', 'old-2']);
    assert.equal(successes(c).length, 0);
});
test('import recovery preserves corrupt original text in a snapshot', async () => {
    const broken = '{"broken":';
    const store = storage({ [KEY]: broken }), c = await client(store);
    await importData(c, seed());
    assert.deepEqual(ids(store), ['old-1', 'old-2']);
    assert.ok(JSON.parse(store.getItem(BACKUPS)).some(b => b.raw === broken));
});
test('historical snapshots rotate at ten and allow undoing a restore', async () => {
    const store = storage({ [KEY]: JSON.stringify(seed()) }), c = await client(store);
    for (let i = 0; i < 12; i++) await add(c, 'n' + i);
    const backups = JSON.parse(store.getItem(BACKUPS));
    assert.equal(backups.length, 10);
    assert.equal(new Set(backups.map(b => b.raw)).size, 10);
    const beforeRestore = raw(store), snapshot = backups.at(-1);
    await c.app.restoreBackup(snapshot);
    assert.equal(raw(store), JSON.stringify(c.app.normalizeImportedData(JSON.parse(snapshot.raw), true)));
    assert.ok(JSON.parse(store.getItem(BACKUPS)).some(b => b.raw === beforeRestore));
});
test('missing main ledger with snapshots is protected from accidental add', async () => {
    const store = storage({ [BACKUPS]: JSON.stringify([{ id: 'b', savedAt: '2026-11-12T00:00:00.000Z', raw: JSON.stringify(seed()) }]) }), c = await client(store);
    await add(c);
    assert.equal(raw(store), null);
    assert.equal(successes(c).length, 0);
});
test('unsupported browser lock API refuses unsafe writes', async () => {
    const store = storage({ [KEY]: JSON.stringify(seed()) }), c = await client(store);
    c.sandbox.navigator.locks = null;
    await add(c);
    assert.deepEqual(ids(store), ['old-1', 'old-2']);
    assert.equal(successes(c).length, 0);
});
test('reload after conflict preserves draft and allows an explicit retry', async () => {
    const store = storage({ [KEY]: JSON.stringify(seed()) }), a = await client(store), b = await client(store);
    await add(a, 'a');
    await add(b, 'b');
    await b.app.reloadData();
    assert.equal(b.app.newTrade.id, 'b');
    await b.app.saveTrade();
    assert.deepEqual(ids(store), ['old-1', 'old-2', 'a', 'b']);
});
test('existing export stays compatible without altering its records', async () => {
    const exportPath = path.resolve(__dirname, '../trading_records_2026-11-12.json');
    const original = fs.readFileSync(exportPath, 'utf8');
    const c = await client();
    const normalized = c.app.normalizeImportedData(JSON.parse(original));
    assert.equal(Object.values(normalized).flat().length, 160);
    assert.equal(fs.readFileSync(exportPath, 'utf8'), original);
});

test('legacy does not replace a missing primary ledger when newer history exists', async () => {
    const legacy = JSON.stringify([record('legacy')]);
    const snapshot = { id: 'recent', savedAt: '2026-11-12T00:00:00.000Z', raw: JSON.stringify(seed()) };
    const store = storage({ [OLD]: legacy, [BACKUPS]: JSON.stringify([snapshot]) }), c = await client(store);
    assert.equal(raw(store), null);
    assert.equal(c.app.storageReady, false);
    assert.equal(store.getItem(OLD), legacy);
});
test('file reading cannot overwrite a ledger that changed while the file was loading', async () => {
    const store = storage({ [KEY]: JSON.stringify(seed()) });
    let newer;
    const c = await client(store, { beforeFileLoad() {
        newer = JSON.stringify({ '2026-11': [...seed()['2026-11'], record('other-page')] });
        store.setItem(KEY, newer);
    }});
    await importData(c, { '2026-12': [record('imported', '2026-12-01')] });
    assert.equal(raw(store), newer);
    assert.equal(successes(c).length, 0);
});
test('cancelled restore preserves both ledger and snapshot history', async () => {
    const snapshot = { id: 'b', savedAt: '2026-11-12T00:00:00.000Z', raw: JSON.stringify({ '2026-11': [record('backup')] }) };
    const original = JSON.stringify(seed()), history = JSON.stringify([snapshot]);
    const store = storage({ [KEY]: original, [BACKUPS]: history }), c = await client(store, { confirm: false });
    await c.app.restoreBackup(snapshot);
    assert.equal(raw(store), original);
    assert.equal(store.getItem(BACKUPS), history);
});
test('an unavailable shared lock cannot produce a successful save', async () => {
    const store = storage({ [KEY]: JSON.stringify(seed()) }), c = await client(store);
    c.sandbox.navigator.locks = { request: async (name, options, run) => run(null) };
    await add(c);
    assert.deepEqual(ids(store), ['old-1', 'old-2']);
    assert.equal(successes(c).length, 0);
});
test('deleting the last record remains a valid empty ledger on reopen', async () => {
    const store = storage({ [KEY]: JSON.stringify({ '2026-11': [record('only')] }) }), c = await client(store);
    await c.app.deleteTrade(c.app.trades['2026-11'][0]);
    assert.equal(raw(store), '{}');
    const reopen = await client(store);
    assert.equal(reopen.app.storageReady, true);
    assert.equal(visibleIds(reopen.app).length, 0);
});
test('cancelled editing followed by adding cannot replace the original record', async () => {
    const store = storage({ [KEY]: JSON.stringify(seed()) }), c = await client(store);
    c.app.editTrade(c.app.trades['2026-11'][0]);
    c.app.dialogVisible = false;
    c.app.startNewTrade();
    c.app.newTrade = record('fresh');
    await c.app.saveTrade();
    assert.deepEqual(ids(store), ['old-1', 'old-2', 'fresh']);
});
test('export uses the latest committed raw ledger even if the page is stale', async () => {
    const store = storage({ [KEY]: JSON.stringify(seed()) }), c = await client(store);
    const latest = JSON.stringify({ '2026-11': [...seed()['2026-11'], record('newer')] });
    store.setItem(KEY, latest);
    let downloaded;
    c.app.downloadData = data => { downloaded = data; };
    c.app.exportData();
    assert.equal(downloaded, latest);
});
test('corrupt backup metadata protects writes but preserves a readable main ledger for export', async () => {
    const original = JSON.stringify(seed()), store = storage({ [KEY]: original, [BACKUPS]: '{bad' }), c = await client(store);
    assert.deepEqual([...visibleIds(c.app)], ['old-1', 'old-2']);
    await add(c);
    assert.equal(raw(store), original);
    assert.equal(c.app.storageReady, false);
});

const PAIR_KEY = 'tradehistory_discipline_ai_connection';
const TOKEN = 'S'.repeat(32);
const connection = JSON.stringify({ token: TOKEN, host: 'fixture.invalid' });
const mistake = (id, reason, date = '2026-11-01') => ({
    ...record(id, date), profit: -5, notes: '一般备注不可发送', failureReason: reason
});
const mistakes = () => ({
    '2026-10': [mistake('m1', '跌破计划止损后没有卖出。', '2026-10-29')],
    '2026-11': [mistake('m2', '该离场的时候又等了一会儿。'), mistake('m3', '触发退出条件还继续拿着。')]
});
const aiResponse = (noteIds, knownId = null) => ({ groups: [{ knownId, noteIds,
    issue: '拖延止损', text: '触发计划止损 → 按计划退出。' }] });
const ok = value => ({ ok: true, json: async () => value });
async function until(predicate) {
    for (let i = 0; i < 30; i++) {
        if (predicate()) return;
        await new Promise(resolve => setImmediate(resolve));
    }
    assert.fail('asynchronous scan did not settle');
}

test('manual discipline remains on the first screen after reopen and is backed up atomically', async () => {
    const original = JSON.stringify(seed());
    const store = storage({ [KEY]: original }), { app } = await client(store);
    app.openDisciplineEditor();
    app.disciplineDraft.text = '开仓前写下退出条件。';
    await app.submitDisciplineEditor();
    assert.equal(app.disciplineEditorOpen, false);
    assert.deepEqual(ids(store), ['old-1', 'old-2']);
    assert.equal(JSON.parse(store.getItem(BACKUPS))[0].raw, original);
    const reopened = (await client(store)).app;
    const rule = reopened.firstDisciplines[0];
    assert.equal(rule.text, '开仓前写下退出条件。');
    assert.equal(rule.issue, '');
    await reopened.changeDiscipline(rule.id, 'toggle');
    assert.equal(reopened.firstDisciplines.length, 0);
    const snapshot = reopened.backupRows.find(row => row.disciplineCount === 1);
    await reopened.restoreBackup(snapshot);
    assert.equal(reopened.firstDisciplines[0].text, rule.text);
});

test('a discipline save failure keeps the original trade archive and draft', async () => {
    const original = JSON.stringify(seed());
    const store = storage({ [KEY]: original }), { app } = await client(store);
    store.failWriteKey = KEY;
    app.openDisciplineEditor();
    app.disciplineDraft.text = '写完等下再试';
    await app.submitDisciplineEditor();
    assert.equal(raw(store), original);
    assert.equal(app.disciplineEditorOpen, true);
    assert.equal(app.disciplineDraft.text, '写完等下再试');
    assert.equal(app.disciplineRules.length, 0);
});

test('legacy imports preserve disciplines while combined export and import retains evidence and omits the AI connection', async () => {
    const store = storage({ [KEY]: JSON.stringify(mistakes()), [PAIR_KEY]: connection });
    const c = await client(store, { fetch: async () => ok(aiResponse([1, 2, 3])) });
    await c.app.scanDisciplines();
    const pending = c.app.pendingDisciplines[0];
    assert.equal(await c.app.saveDisciplineText(pending.id, pending.text), true);
    let exported;
    c.app.downloadData = text => { exported = text; };
    c.app.exportData();
    assert.ok(!exported.includes(TOKEN));
    const target = await client();
    await importData(target, JSON.parse(exported));
    assert.equal(target.app.disciplineRules[0].evidence.length, 3);
    assert.deepEqual(ids(target.store), ['m1', 'm2', 'm3']);
    const wrong = JSON.parse(exported);
    wrong.disciplines[0].evidence.push(wrong.disciplines[0].evidence[0]);
    const before = raw(target.store);
    await importData(target, wrong);
    assert.equal(raw(target.store), before);
    await importData(target, seed());
    assert.deepEqual(ids(target.store), ['old-1', 'old-2']);
    assert.equal(target.app.disciplineRules[0].evidence.length, 3);
});

test('AI does not receive notes before opt-in; first scan uses only temporary IDs and failure descriptions', async () => {
    const store = storage({ [KEY]: JSON.stringify(mistakes()) });
    const calls = [];
    const c = await client(store, { fetch: async (url, options) => {
        calls.push([url, JSON.parse(options.body)]);
        return ok(url.endsWith('/status') ? { host: 'fixture.invalid', model: 'fixture' } : aiResponse([1, 1, 2]));
    }});
    await c.app.scanDisciplines(true);
    assert.equal(calls.length, 0);
    c.app.openDisciplineAi();
    c.app.disciplineAiCode = TOKEN;
    await c.app.probeDisciplineAi();
    assert.deepEqual(calls, [['http://127.0.0.1:8768/status', {}]]);
    await c.app.enableDisciplineAi();
    assert.deepEqual(calls[1][1], {
        notes: [1,2,3].map((id, index) => ({ id, text: Object.values(mistakes()).flat()[index].failureReason })), known: []
    });
    assert.equal(c.app.pendingDisciplines.length, 0, 'two different records are below the threshold');
    assert.equal(c.app.disciplineRules.length, 0);
});

test('third distinct mistake triggers a review, manual approval adds one rule, and later recurrence links instead of duplicating', async () => {
    const initial = mistakes();
    const third = initial['2026-11'].pop();
    const store = storage({ [KEY]: JSON.stringify(initial), [PAIR_KEY]: connection });
    let calls = 0;
    const c = await client(store, { fetch: async (_url, options) => {
        const body = JSON.parse(options.body);
        calls++;
        assert.equal(body.notes.length, calls === 1 ? 3 : 4);
        if (calls === 1) assert.deepEqual(ids(store), ['m1', 'm2', 'm3']);
        return ok(aiResponse(body.notes.map(row => row.id), calls === 1 ? null : 1));
    }});
    await c.app.scanDisciplines();
    assert.equal(calls, 0);
    c.app.editTrade(c.app.trades['2026-11'][0]);
    c.app.newTrade.failureReason += '（改了一次）';
    await c.app.saveTrade();
    assert.equal(calls, 0);
    c.app.startNewTrade(); c.app.newTrade = third;
    await c.app.saveTrade();
    await until(() => !c.app.disciplineAiBusy);
    assert.equal(c.app.pendingDisciplines.length, 1);
    assert.equal(c.app.disciplineRules.length, 0);
    assert.equal(c.app.pendingDisciplines[0].evidence[0].date, '2026-10-29');
    c.app.openDisciplineEditor(c.app.pendingDisciplines[0]);
    c.app.disciplineDraft.text = '到预设止损位就按计划退出。';
    await c.app.submitDisciplineEditor();
    c.app.newTrade = mistake('m4', '到止损点又改了计划。');
    await c.app.saveTrade();
    await until(() => !c.app.disciplineAiBusy);
    assert.equal(c.app.disciplineRules.length, 1);
    assert.equal(c.app.disciplineRules[0].text, '到预设止损位就按计划退出。');
    assert.equal(c.app.disciplineRules[0].evidence.length, 4);
    assert.equal(c.app.pendingDisciplines.length, 0);
    assert.equal(calls, 2);
});

test('an edited or removed source invalidates an old pending suggestion even if AI responds late', async () => {
    const store = storage({ [KEY]: JSON.stringify(mistakes()), [PAIR_KEY]: connection });
    let resolveCall;
    let calls = 0;
    const c = await client(store, { fetch: async () => ++calls === 1 ? ok(aiResponse([1,2,3])) : new Promise(resolve => { resolveCall = resolve; }) });
    await c.app.scanDisciplines();
    const before = c.app.pendingDisciplines[0];
    const scan = c.app.scanDisciplines(true);
    c.app.disconnectDisciplineAi();
    await c.app.deleteTrade(c.app.trades['2026-11'][0]);
    resolveCall(ok(aiResponse([1,2,3], 1)));
    await scan;
    assert.equal(c.app.pendingDisciplines.length, 0);
    assert.equal(await c.app.saveDisciplineText(before.id, before.text), false);
    assert.deepEqual(ids(store), ['m1', 'm3']);
    assert.equal(c.app.disciplineRules.length, 0);
});

test('AI network failure after a trade save cannot undo that save or close the editor before persistence', async () => {
    const initial = mistakes();
    const third = initial['2026-11'].pop();
    const store = storage({ [KEY]: JSON.stringify(initial), [PAIR_KEY]: connection });
    const c = await client(store, { fetch: async () => { throw new Error('fixture offline'); } });
    c.app.startNewTrade(); c.app.newTrade = third;
    await c.app.saveTrade();
    await until(() => !c.app.disciplineAiBusy);
    assert.equal(c.app.dialogVisible, false);
    assert.deepEqual(ids(store), ['m1', 'm2', 'm3']);
    assert.equal(successes(c).length, 1);
    assert.equal(c.app.disciplineAiError, true);
    assert.equal(c.app.storageReady, true);
});

test('dismissed theme survives a reload and is not suggested again', async () => {
    const store = storage({ [KEY]: JSON.stringify(mistakes()), [PAIR_KEY]: connection });
    const fetch = async () => ok(aiResponse([1,2,3]));
    const first = (await client(store, { fetch })).app;
    await first.scanDisciplines();
    await first.changeDiscipline(first.pendingDisciplines[0].id, 'dismiss');
    const reopened = (await client(store, { fetch })).app;
    await reopened.scanDisciplines(true);
    assert.equal(reopened.disciplines.length, 1);
    assert.equal(reopened.disciplines[0].status, 'dismissed');
    assert.equal(reopened.pendingDisciplines.length, 0);
});
