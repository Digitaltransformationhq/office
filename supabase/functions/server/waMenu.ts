// The WhatsApp menu: what to answer when a client writes "Hi" or taps an option.
//
// Pure decisions only, no database and no network, so it can be tested on its
// own: scripts/test-whatsapp-menu.mjs. index.tsx (WHATSAPP block) looks up the
// clients, sends the answer and notifies staff.
//
// No state is kept between messages. Each option's id carries everything the
// next step needs: "menu|<action>|<choice>|<client id>". The client id is still
// checked against the sender's number every time.

import { documentLabel } from './vault.ts';

/** A document the client wants. index.tsx checks who is asking, then finds it. */
export type DocumentWant =
  | { kind: 'document'; docType: string; period: string | null; label: string }
  | { kind: 'file'; documentId: string }
  /** Show the client's other documents. */
  | { kind: 'list' };

export type MenuClient = { id: string; name: string };
export type MenuRow = { id: string; title: string; description?: string };
export type MenuReply =
  | { kind: 'text'; text: string }
  | { kind: 'list'; text: string; button: string; rows: MenuRow[] }
  /** The caller adds the client's link, or uses `fallback` if they have none. */
  | { kind: 'upload-link'; text: string; fallback: string }
  | { kind: 'want'; want: DocumentWant };
export type MenuPlan = {
  /** What to send back; null to leave the message to staff. */
  reply: MenuReply | null;
  /** What to tell staff; null when the client is only moving through the menu. */
  notify: string | null;
  /** The client this is about, once known. */
  clientId: string | null;
};

// Meta's limits for a list message.
const MAX_ROWS = 10;
const MAX_TITLE = 24;
const MAX_DESCRIPTION = 72;

export const cut = (value: string, max: number) => value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`;
export const optionId = (action: string, choice = '', clientId = '') => `menu|${action}|${choice}|${clientId}`;

function parseOption(id: string | null | undefined) {
  const m = /^menu\|([a-z]+)\|([^|]*)\|(.*)$/.exec(id || '');
  return m ? { action: m[1], choice: m[2], clientId: m[3] } : null;
}

/** Lower case, with punctuation and emoji removed. */
export const plainWords = (text: string) =>
  text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();

const GREETING = /^(h+i+|he+y+|hello+|helo|hlo|namaste|namaskar|नमस्ते|नमस्कार|નમસ્તે|નમસ્કાર|good (morning|afternoon|evening)|menu|start)(?= |$)/u;
const AFTER_GREETING = /^( (sir|madam|mam|maam|ji|team|there|all|kaps|hi+|hello))*$/u;
const KEYWORDS: Record<string, string> = {
  itr: 'itr', 'income tax': 'itr', 'income tax return': 'itr',
  gst: 'gst',
  documents: 'docs', 'other documents': 'docs',
  upload: 'upload', 'upload documents': 'upload', 'upload link': 'upload',
  staff: 'staff', 'talk to staff': 'staff', call: 'staff', 'call me': 'staff',
};

const GST_CHOICES: Record<string, { title: string; description: string }> = {
  gstr1: { title: 'GSTR-1', description: 'A filed sales return' },
  gstr3b: { title: 'GSTR-3B', description: 'A filed monthly or quarterly return' },
  certificate: { title: 'GST certificate', description: 'Your GST registration certificate' },
  other: { title: 'Other GST query', description: 'A notice, a payment or anything else' },
};

/** The last nine completed months, newest first, by India's date. */
export function gstMonths(now: Date): string[] {
  const india = new Date(now.getTime() + 5.5 * 3600 * 1000);
  return Array.from({ length: 9 }, (_, i) =>
    new Date(Date.UTC(india.getUTCFullYear(), india.getUTCMonth() - 1 - i, 1)).toISOString().slice(0, 7));
}

/** The last three completed financial years, newest first, by India's date. */
export function itrYears(now: Date): string[] {
  const india = new Date(now.getTime() + 5.5 * 3600 * 1000);
  const newest = india.getUTCFullYear() - (india.getUTCMonth() >= 3 ? 1 : 2);
  return [0, 1, 2].map(back => `${newest - back}-${String((newest - back + 1) % 100).padStart(2, '0')}`);
}

const assessmentYear = (fy: string) => {
  const start = Number(fy.slice(0, 4)) + 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
};

function mainMenu(clients: MenuClient[], opening?: string): MenuReply {
  const name = clients.length === 1 ? ` ${clients[0].name}` : '';
  return {
    kind: 'list',
    text: opening || `Hello${name}, welcome to KAPS & Co. How can we help you today?`,
    button: 'Choose a service',
    rows: [
      { id: optionId('itr'), title: 'ITR', description: 'Get a copy of your income tax return' },
      { id: optionId('gst'), title: 'GST', description: 'Returns, certificate or a GST query' },
      { id: optionId('docs'), title: 'Other documents', description: 'Computation, financial statements and more' },
      { id: optionId('upload'), title: 'Upload documents', description: 'Get your secure upload link' },
      { id: optionId('staff'), title: 'Talk to staff', description: 'Ask our team to contact you' },
    ],
  };
}

function chooseClient(action: string, clients: MenuClient[]): MenuReply {
  const sorted = [...clients].sort((a, b) => a.name.localeCompare(b.name));
  const shown = sorted.length > MAX_ROWS ? sorted.slice(0, MAX_ROWS - 1) : sorted;
  const rows: MenuRow[] = shown.map(cl => ({
    id: optionId(action, '', cl.id),
    title: cut(cl.name, MAX_TITLE),
    ...(cl.name.length > MAX_TITLE ? { description: cut(cl.name, MAX_DESCRIPTION) } : {}),
  }));
  if (shown.length < sorted.length) {
    rows.push({ id: optionId('staff'), title: 'Not listed here', description: 'Ask our team to contact you' });
  }
  return { kind: 'list', text: 'Who is this for?', button: 'Choose a name', rows };
}

/**
 * Decide the answer to one incoming message.
 *
 * `clients` are the active clients registered with the sender's number. Asking
 * for a document only returns a `want`: who is asking is checked before anything
 * is sent.
 */
export function planMenuReply(input: {
  text: string; optionId?: string | null; clients: MenuClient[]; now: Date;
}): MenuPlan {
  const { text, clients, now } = input;
  const words = plainWords(text);
  const option = parseOption(input.optionId);
  const greeting = GREETING.exec(words);
  const action = option?.action || KEYWORDS[words] || (greeting ? 'menu' : null);

  // Anything else is for a person to read.
  if (!action) return { reply: null, notify: text, clientId: null };

  if (!clients.length) {
    return {
      reply: { kind: 'text', text: 'Hello, thank you for contacting KAPS & Co. Please reply with your name and what you need, and our team will contact you.' },
      notify: text, clientId: null,
    };
  }

  if (action === 'menu') {
    // "Hi, my refund has not come" gets the menu, and staff see it too.
    const onlyGreeting = AFTER_GREETING.test(words.slice(greeting![0].length));
    return { reply: mainMenu(clients), notify: onlyGreeting ? null : text, clientId: null };
  }

  if (action === 'staff') {
    return {
      reply: { kind: 'text', text: 'Thank you. We have told our team, and someone will contact you during office hours.' },
      notify: 'Asked to talk to staff. Please contact them.', clientId: null,
    };
  }

  const client = option?.clientId
    ? clients.find(cl => cl.id === option.clientId)
    : clients.length === 1 ? clients[0] : undefined;
  // An old menu for a client who no longer has this number, or an unknown option.
  if ((option?.clientId && !client) || !['itr', 'gst', 'docs', 'file', 'upload'].includes(action)) {
    return { reply: mainMenu(clients, 'That option is no longer available. Please choose again.'), notify: null, clientId: null };
  }
  if (!client) return { reply: chooseClient(action, clients), notify: null, clientId: null };

  if (action === 'upload') {
    return {
      reply: {
        kind: 'upload-link',
        text: `Please use this secure link to upload documents for ${client.name}:`,
        fallback: `We will send you an upload link for ${client.name} shortly.`,
      },
      notify: null, clientId: client.id,
    };
  }

  const choice = option?.choice || '';
  const want = (w: DocumentWant): MenuPlan => ({ reply: { kind: 'want', want: w }, notify: null, clientId: client.id });
  const document = (docType: string, period: string | null, label = documentLabel(docType, period)) =>
    want({ kind: 'document', docType, period, label });
  const list = (text: string, button: string, rows: MenuRow[]): MenuPlan =>
    ({ reply: { kind: 'list', text, button, rows }, notify: null, clientId: client.id });

  if (action === 'docs') {
    return choice === 'else' ? document('other', null, 'Another document') : want({ kind: 'list' });
  }
  if (action === 'file') return want(/^\d+$/.test(choice) ? { kind: 'file', documentId: choice } : { kind: 'list' });

  if (action === 'itr') {
    if (itrYears(now).includes(choice)) return document('itr', choice);
    if (choice === 'earlier') return document('itr', null, 'ITR for an earlier year');
    return list(`Which year's ITR do you need for ${client.name}?`, 'Choose a year', [
      ...itrYears(now).map(fy => ({ id: optionId('itr', fy, client.id), title: `FY ${fy}`, description: `Assessment year ${assessmentYear(fy)}` })),
      { id: optionId('itr', 'earlier', client.id), title: 'Earlier year' },
    ]);
  }

  // GST: the choice is a kind of document, then "gstr3b.2026-11" with its month.
  const [kind, month] = choice.split('.');
  if (kind === 'certificate') return document('gst_certificate', null);
  if (kind === 'other') {
    return {
      reply: { kind: 'text', text: 'Thank you. We have told our team, and someone will contact you during office hours.' },
      notify: 'Has a GST query. Please contact them.', clientId: client.id,
    };
  }
  if (kind === 'gstr1' || kind === 'gstr3b') {
    const name = GST_CHOICES[kind].title;
    if (month && /^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return document(kind, month);
    if (month === 'earlier') return document(kind, null, `${name} for an earlier month`);
    return list(`Which month's ${name} do you need for ${client.name}?`, 'Choose a month', [
      ...gstMonths(now).map(m => ({ id: optionId('gst', `${kind}.${m}`, client.id), title: documentLabel(kind, m).replace(`${name} for `, '') })),
      { id: optionId('gst', `${kind}.earlier`, client.id), title: 'Earlier month' },
    ]);
  }
  return list(`What do you need for ${client.name}?`, 'Choose an option',
    Object.entries(GST_CHOICES).map(([key, row]) => ({ id: optionId('gst', key, client.id), ...row })));
}
