// node scripts/test-whatsapp-menu.mjs
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const server = fileURLToPath(new URL('../supabase/functions/server/', import.meta.url));
const { outputFiles } = await build({
  stdin: { contents: "export * from './waMenu.ts'; export * from './vault.ts';", resolveDir: server },
  bundle: true, write: false, format: 'esm',
});
const { planMenuReply, itrYears, gstMonths, cleanPeriod, documentLabel, isPanAnswer, panMatches } =
  await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);

const now = new Date('2026-12-18T06:00:00Z');
const one = [{ id: 'client:1', name: 'Ramesh Patel' }];
const two = [...one, { id: 'client:2', name: 'Patel Engineering and Fabrication Works Private Limited' }];
const ask = (text, clients = one, optionId = null) => planMenuReply({ text, optionId, clients, now });
const tap = (plan, title, clients = one) => {
  const row = plan.reply.rows.find(r => r.title === title);
  assert.ok(row, `no option "${title}"`);
  return ask(title, clients, row.id);
};
const isMenu = plan => plan.reply?.rows?.map(r => r.title).join() === 'ITR,GST,Other documents,Upload documents,Talk to staff';

// Greetings open the menu without ringing staff.
for (const hi of ['Hi', 'hii', 'HELLO!', 'Hi 🙏', 'hey', 'Hello sir', 'Namaste ji', 'नमस्ते', 'નમસ્તે', 'Good morning', 'menu', 'start']) {
  const plan = ask(hi);
  assert.ok(isMenu(plan), hi);
  assert.equal(plan.notify, null, hi);
}
// A greeting with a message in it also reaches staff.
assert.ok(isMenu(ask('Hi, my refund has not come')));
assert.equal(ask('Hi, my refund has not come').notify, 'Hi, my refund has not come');
// Anything else is left to staff.
for (const other of ['Payment done', 'history please', 'high value notice', '[image]', '👍']) {
  assert.deepEqual(ask(other), { reply: null, notify: other, clientId: null });
}

// ITR: year, then the document is wanted. Nothing here decides to send it.
const years = tap(ask('Hi'), 'ITR');
assert.deepEqual(years.reply.rows.map(r => r.title), ['FY 2025-26', 'FY 2024-25', 'FY 2023-24', 'Earlier year']);
assert.equal(years.reply.rows[0].description, 'Assessment year 2026-27');
const itr = tap(years, 'FY 2025-26');
assert.deepEqual(itr.reply, { kind: 'want', want: { kind: 'document', docType: 'itr', period: '2025-26', label: 'ITR for FY 2025-26' } });
assert.equal(tap(years, 'Earlier year').reply.want.period, null);
assert.equal(itr.clientId, 'client:1');
assert.deepEqual(itrYears(new Date('2027-03-31T18:00:00Z'))[0], '2025-26');
assert.deepEqual(itrYears(new Date('2027-03-31T19:00:00Z'))[0], '2026-27');
assert.deepEqual(itrYears(new Date('2101-05-01T00:00:00Z')), ['2100-01', '2099-00', '2098-99']);

// GST, uploads and staff.
const months = tap(tap(ask('Hi'), 'GST'), 'GSTR-3B');
assert.equal(months.reply.rows[0].title, 'Nov 2026');
assert.deepEqual(tap(months, 'Nov 2026').reply.want, { kind: 'document', docType: 'gstr3b', period: '2026-11', label: 'GSTR-3B for Nov 2026' });
assert.equal(tap(tap(ask('Hi'), 'GST'), 'GST certificate').reply.want.docType, 'gst_certificate');
assert.equal(gstMonths(new Date('2026-12-31T19:00:00Z'))[0], '2026-12');
assert.equal(tap(ask('Hi'), 'Other documents').reply.want.kind, 'list');
assert.equal(tap(ask('Hi'), 'Upload documents').reply.kind, 'upload-link');
assert.match(tap(ask('Hi'), 'Talk to staff').notify, /talk to staff/);
assert.equal(ask('itr').reply.button, 'Choose a year');

// One phone, several clients: ask which, and carry the answer through.
const who = tap(ask('Hi', two), 'ITR', two);
assert.deepEqual(who.reply.rows.map(r => r.id), ['menu|itr||client:2', 'menu|itr||client:1']);
assert.equal(ask('x', two, who.reply.rows[0].id).clientId, 'client:2');
const many = Array.from({ length: 14 }, (_, i) => ({ id: `client:${i}`, name: `Client ${i}` }));
assert.equal(tap(ask('Hi', many), 'GST', many).reply.rows.at(-1).title, 'Not listed here');

// A client id that does not belong to this number is never used.
for (const id of ['menu|itr|2025-26|client:9', 'menu|upload||client:9', 'menu|bogus||', 'menu|gst|constructor|client:9']) {
  const plan = ask('x', one, id);
  assert.ok(isMenu(plan), id);
  assert.equal(plan.clientId, null);
}
assert.equal(ask('x', one, 'menu|gst|constructor|client:1').reply.kind, 'list');

// A number we do not know learns nothing.
assert.equal(ask('Hi', []).reply.kind, 'text');
assert.equal(ask('Hi', []).notify, 'Hi');

// Every list is within Meta's limits.
for (const clients of [one, two, many]) {
  const menu = ask('Hi', clients);
  const plans = [menu];
  for (const row of menu.reply.rows) {
    const next = ask('x', clients, row.id);
    plans.push(next, ...(next.reply.rows || []).map(r => ask('x', clients, r.id)));
  }
  for (const { reply } of plans.filter(p => p.reply.kind === 'list')) {
    assert.ok(reply.button.length <= 20 && reply.text.length <= 1024 && reply.rows.length <= 10);
    assert.equal(new Set(reply.rows.map(r => r.id)).size, reply.rows.length);
    for (const r of reply.rows) assert.ok(r.title.length <= 24 && r.id.length <= 200 && (r.description || '').length <= 72, r.title);
  }
}
// Document periods and the PAN check.
assert.equal(cleanPeriod('itr', '2025-26'), '2025-26');
assert.equal(cleanPeriod('itr', '2099-00'), '2099-00');
assert.equal(cleanPeriod('itr', '2025-27'), undefined);
assert.equal(cleanPeriod('gstr1', '2026-13'), undefined);
assert.equal(cleanPeriod('gst_certificate', 'x'), null);
assert.equal(cleanPeriod('constructor', ''), undefined);
assert.equal(documentLabel('other', null, 'Udyam certificate'), 'Udyam certificate');
assert.ok(isPanAnswer('234f') && isPanAnswer('abcde 1234 f') && !isPanAnswer('Hi') && !isPanAnswer('menu'));
assert.ok(panMatches(' 234f ', 'ABCDE1234F') && panMatches('abcde1234f', 'ABCDE1234F'));
assert.ok(!panMatches('234G', 'ABCDE1234F') && !panMatches('', '') && !panMatches('null', null));

console.log('WhatsApp menu: all checks passed');
