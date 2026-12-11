'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { runInNewContext } = require('node:vm');
const { randomUUID } = require('node:crypto');
const html = readFileSync(resolve(__dirname, '../交易分析.html'), 'utf8');
const script = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]).find(s => s.includes('createApp({'));
const plain = value => JSON.parse(JSON.stringify(value));
const row = (id, date, type, quantity, price, net = 0, extra = {}) =>
    ({ id, date, stock: '000001', stockName: '测试股票', type, quantity, price, profit: net, notes: '', failureReason: '', ...extra });
const makeArchive = rows => rows.reduce((archive, r) => {
    (archive[r.date.slice(0, 7)] ??= []).push(r); return archive;
}, {});
let options;
runInNewContext(script, {
    Vue: { createApp(value) { options = value; return { use() { return this; }, mount() {} }; } },
    crypto: { randomUUID },
    ElementPlus: { ElMessage: { warning() {}, error() {}, success() {} } }
});
const seed = [row('buy', '2026-11-29', 'buy', 1000, 10), row('add', '2026-12-02', 'add', 500, 12)];
const sale = (quantity = 800, price = 13, date = '2026-12-19') => row('sale', date, 'reduce', quantity, price);
function client(entries = seed, draft = sale()) {
    const app = options.data();
    for (const [name, fn] of Object.entries(options.methods)) app[name] = fn.bind(app);
    for (const [name, fn] of Object.entries(options.computed)) Object.defineProperty(app, name, { get: fn.bind(app) });
    app.trades = makeArchive(entries);
    app.storageReady = true;
    app.storageLoading = false;
    app.lastStoredData = JSON.stringify(app.trades);
    app.newTrade = { ...draft };
    app.$nextTick = () => {};
    app.saveData = async archive => { app.saved = plain(archive); return true; };
    return app;
}
const allocation = app => plain(app.saleProfitPreview.lots.map(lot => [lot.id, lot.quantity]));
const preview = app => app.saleProfitPreview.profit;
const expectNoProfit = app => assert.equal(preview(app), null);

test('cross-month reduction, source reallocation, and effective execution price recalculate without mutating purchases', async () => {
    const app = client();
    app.selectedMonth = '12';
    assert.equal(preview(app), 1400);
    assert.deepEqual(allocation(app), [['add', 500], ['buy', 300]]);
    app.setSaleAllocation('add', 0);
    expectNoProfit(app);
    app.setSaleAllocation('buy', 800);
    assert.equal(preview(app), 2400);
    app.newTrade.price = 12.5;
    assert.equal(preview(app), 2000);
    await app.saveTrade();
    assert.deepEqual(app.saved['2026-11'][0], seed[0]);
    assert.deepEqual(app.saved['2026-12'][0], seed[1]);
    const saved = app.saved['2026-12'][1];
    assert.equal(saved.profit, 2000);
    assert.deepEqual(saved.profitMatch.lots, [{ id: 'buy', date: seed[0].date, price: 10, quantity: 800 }]);
});

test('confirmed consumption persists, and a clear uses all remaining lots', async () => {
    const first = client();
    await first.saveTrade();
    const entries = Object.values(first.saved).flat();
    const app = client(entries, row('close', '2026-12-20', 'sell', 100, 9));
    assert.equal(app.salePosition.remaining, 700);
    expectNoProfit(app);
    app.fillSaleCloseQuantity();
    assert.equal(app.newTrade.quantity, 700);
    assert.equal(preview(app), -700);
    assert.deepEqual(allocation(app), [['buy', 700]]);
    await app.saveTrade();
    const closed = Object.values(app.saved).flat();
    const later = client([...closed, row('again', '2026-12-23', 'buy', 200, 20)], sale(100, 21, '2026-12-24'));
    assert.equal(preview(later), 100);
    assert.deepEqual(allocation(later), [['again', 100]]);
});

test('legacy reductions with multiple lots require acknowledgement and are not silently assigned', async () => {
    const app = client([...seed, row('legacy', '2026-12-06', 'reduce', 300, 13, 825)]);
    expectNoProfit(app);
    await app.saveTrade();
    assert.equal(app.saved, undefined);
    app.setSaleCheck('legacy', true);
    assert.equal(preview(app), 2000);
    assert.deepEqual(allocation(app), [['add', 200], ['buy', 600]]);
});

test('same-day ordering still requires confirmation despite a different name; snapshots replay', async () => {
    const app = client([row('same', '2026-12-19', 'buy', 100, 10, 0, { stockName: '原名称' })],
        sale(60, 12));
    assert.equal(app.salePosition.check, 'sameDay');
    expectNoProfit(app);
    app.setSaleCheck('sameDay', true);
    assert.equal(preview(app), 120);
    await app.saveTrade();
    const next = client(Object.values(app.saved).flat(), row('next', '2026-12-20', 'reduce', 40, 12));
    assert.equal(preview(next), 80);
    assert.deepEqual(allocation(next), [['same', 40]]);
});

test('ambiguous latest same-day buy order requires explicit allocation and earlier closed cycles never provide costs', () => {
    const app = client([...seed, row('add2', '2026-12-02', 'add', 500, 11)], sale(100));
    expectNoProfit(app);
    app.setSaleAllocation('add', 100);
    app.setSaleAllocation('add2', 0);
    assert.equal(preview(app), 100);
    const empty = client([...seed, row('closed', '2026-12-17', 'sell', 1500, 13)], sale(100));
    expectNoProfit(empty);
});

test('missing cost, excess shares and future exits cannot be auto-saved; intentional zero is allowed manually', async () => {
    for (const app of [client([row('missing', '2026-12-01', 'buy', 1000, 0)]), client(seed, sale(1600)),
        client([...seed, row('future', '2026-12-25', 'reduce', 100, 12)])]) {
        expectNoProfit(app);
        await app.saveTrade();
        assert.equal(app.saved, undefined);
        app.setSaleProfitMode('manual');
        await app.saveTrade();
        assert.equal(app.saved, undefined);
        app.newTrade.profit = 0;
        await app.saveTrade();
        assert.equal(app.saved['2026-12'].at(-1).profit, 0);
        assert.equal(app.saved['2026-12'].at(-1).profitSource, 'manual');
        assert.equal(app.saved['2026-12'].at(-1).profitMatch, undefined);
    }
});

test('editing notes and name preserves a saved calculation even with changed source; future previews refuse invalid allocations', async () => {
    const first = client();
    await first.saveTrade();
    const entries = Object.values(first.saved).flat();
    const saved = entries.at(-1);
    entries[0].price = 9;
    const app = client(entries);
    app.editTrade(saved);
    app.newTrade.notes = '复盘';
    app.newTrade.stockName = '修正后的股票名称';
    assert.equal(app.saleProfitMode, 'saved');
    await app.saveTrade();
    assert.deepEqual(app.saved['2026-12'].at(-1), { ...saved, notes: '复盘', stockName: '修正后的股票名称' });
    const later = client(entries, row('later', '2026-12-20', 'reduce', 10, 12));
    expectNoProfit(later);
});

test('correcting only the name retains the draft allocation; code/date/type changes or ledger updates invalidate it', () => {
    for (const [field, value] of [['stock', '000002'], ['date', '2026-12-20'], ['type', 'sell'], ['archive', 'new epoch']]) {
        const app = client([...seed, row('same-day-add', '2026-12-19', 'add', 200, 12)]);
        app.setSaleCheck('sameDay', true);
        app.setSaleAllocation('buy', 800);
        app.setSaleAllocation('add', 0);
        app.setSaleAllocation('same-day-add', 0);
        app.newTrade.stockName = '修正名称';
        assert.equal(preview(app), 2400);
        assert.deepEqual(allocation(app), [['buy', 800]]);
        if (field === 'archive') app.lastStoredData = value;
        else app.newTrade[field] = value;
        assert.equal(app.currentSaleSettings.checks, undefined);
        assert.equal(app.currentSaleSettings.allocations, undefined);
    }
});

test('empty names are allowed, but same-name buys with a different code never contribute', () => {
    const namedOtherCode = row('other-code', '2026-12-18', 'add', 300, 20, 0, { stock: '000002' });
    const unnamed = row('unnamed', '2026-12-01', 'buy', 200, 10, 0, { stockName: undefined });
    expectNoProfit(client([namedOtherCode], sale(100)));
    for (const stockName of ['测试股票', '']) {
        const app = client([unnamed, namedOtherCode], { ...sale(100), stockName });
        assert.equal(preview(app), 300);
        assert.deepEqual(allocation(app), [['unnamed', 100]]);
    }
});

test('rounds final signed P&L to cents, not each price or lot', () => {
    const app = client([row('small', '2026-12-01', 'buy', 20, 0.396)], sale(5, 0.395));
    assert.equal(preview(app), -0.01);
    app.newTrade.price = 0.397;
    assert.equal(preview(app), 0.01);
});

test('ignores incomplete pre-start history but includes purchases on November 12', async () => {
    const ticker = '159938';
    const oldSale = row('pre-start-reduce', '2025-09-01', 'reduce', 40400, 0.757, 11, { stock: ticker, stockName: '旧名称' });
    const oldBuy = row('pre-start-buy', '2026-11-11', 'buy', 60000, 0.702, 0, { stock: ticker, stockName: '旧名称' });
    const start = row('start-date-buy', '2026-11-12', 'buy', 102400, 0.639, 0, { stock: ticker, stockName: '医疗ETF广发' });
    const app = client([oldSale, oldBuy, start], { ...sale(100, 0.650, '2026-11-19'), stock: ticker, stockName: '医药ETF广发' });
    assert.equal(app.salePosition.check, null);
    assert.equal(preview(app), 1.10);
    assert.equal(app.salePosition.remaining, 102400);
    assert.deepEqual(allocation(app), [['start-date-buy', 100]]);
    await app.saveTrade();
    assert.deepEqual(app.saved['2025-09'][0], oldSale);
    assert.deepEqual(app.saved['2026-11'].slice(0, 2), [oldBuy, start]);
});

test('pre-start purchases cannot fund a current sale, and a pre-start draft can be saved only with manual profit', async () => {
    const oldBuy = row('old-buy', '2026-11-10', 'buy', 500, 10);
    const current = client([oldBuy], sale(100, 13, '2026-11-19'));
    expectNoProfit(current);
    const past = client([oldBuy], sale(100, 13, '2026-11-11'));
    expectNoProfit(past);
    assert.match(past.saleProfitPreview.message, /2026-11-12/);
    await past.saveTrade();
    assert.equal(past.saved, undefined);
    past.setSaleProfitMode('manual');
    past.newTrade.profit = 300;
    await past.saveTrade();
    assert.equal(past.saved['2026-11'][1].profitSource, 'manual');
});

test('an unmatched reduction on the start date still blocks the holding calculation', () => {
    const app = client([row('unmatched', '2026-11-12', 'reduce', 100, 10), row('later-buy', '2026-11-13', 'buy', 200, 11)], sale(100, 13, '2026-11-19'));
    expectNoProfit(app);
    assert.match(app.salePosition.message, /历史减仓超过/);
});
