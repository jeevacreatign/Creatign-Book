// Business operations for every module. Each mutating function validates input,
// writes to the in-memory database, then the router calls commit() which
// recomputes derived state, rebuilds the ledger and persists to disk.
import { computeTotals } from '../shared/calc';
import { APPROVAL_KINDS, POSTED_STATUS, approvalEnabled, isUnposted, needsApproval } from '../shared/approval';
import { ACCOUNT_IDS as A, DOC_META } from '../shared/docmeta';
import { dueDateFor, money, nextRecurrence, round2, today } from '../shared/format';
import { customFieldsFor, docDefaults } from '../shared/pdfTemplate';
import { GST_ACCOUNTS, computeTax, isIntraState, stateFromGstin, taxRate, treatmentNeedsGstin } from '../shared/gst';

const GSTIN_RE = /^[0-9]{2}[A-Z0-9]{10}[0-9A-Z]{3}$/;
import type {
  Contact,
  Database,
  DocKind,
  Expense,
  Item,
  LineItem,
  PaymentMade,
  PaymentReceived,
  RecurringExpense,
  Refund,
  TxnDoc,
} from '../shared/types';
import { getDb, newId, now, peekNumber, persist, takeNumber } from './db';
import { applyTotals, expenseFromProfile, expenseGst, logActivity, makeDocFromProfile, recompute, runRecurring } from './engine';

import { HttpError } from './http';
import { stockShortfall } from './catalog';
import { assertSameCurrency, codeOf, contactCurrency, describeAmount, findCurrency, refundRate, resolveFx } from './fx';
import { moneyIn, rateLabel, toBase, fxOf, isIsoCode } from '../shared/currency';
export { HttpError };
const bad = (msg: string) => new HttpError(400, msg);

// ------------------------------------------------------------------ account checks
// Every account id that reaches the ledger must be an account in the chart of accounts, of a kind
// that fits where it is used. An unknown id would post a journal line to nothing and leave the
// Trial Balance out of balance.
type AccountRule = { what: string; ok: (a: { type: string; subType: string }) => boolean };
const cashLike = (a: { subType: string }) => ['cash', 'bank', 'credit_card', 'payment_clearing'].includes(a.subType);
export const ACCOUNT_RULES = {
  /** where money received is deposited */
  depositTo: { what: 'a cash, bank, card or current asset account', ok: (a) => cashLike(a) || a.subType === 'other_current_asset' } as AccountRule,
  /** where money paid out comes from */
  paidThrough: { what: 'a cash, bank, card, current asset, current liability or equity account', ok: (a) => cashLike(a) || ['other_current_asset', 'other_current_liability', 'equity'].includes(a.subType) } as AccountRule,
  /** the account an expense is booked to */
  expense: { what: 'an expense or asset account', ok: (a) => a.type === 'expense' || a.subType === 'fixed_asset' || a.subType === 'other_current_asset' } as AccountRule,
  /** item lines of sales and purchase documents (receivables and payables are kept for the contact) */
  line: { what: 'an income, expense, asset, liability or equity account other than Accounts Receivable or Payable', ok: (a) => a.subType !== 'accounts_receivable' && a.subType !== 'accounts_payable' } as AccountRule,
  receivable: { what: 'an Accounts Receivable account', ok: (a) => a.subType === 'accounts_receivable' } as AccountRule,
  payable: { what: 'an Accounts Payable account', ok: (a) => a.subType === 'accounts_payable' } as AccountRule,
};

/** The id of an existing account that fits the rule; 400 otherwise. */
export function checkAccount(id: unknown, label: string, rule?: AccountRule): string {
  const key = typeof id === 'string' ? id.trim() : '';
  if (!key) throw bad(`${label} is required`);
  const a = getDb().accounts.find((x) => x.id === key);
  if (!a) throw bad(`${label}: account "${key}" does not exist in the chart of accounts`);
  if (rule && !rule.ok(a)) throw bad(`${label}: ${a.name} cannot be used here. Choose ${rule.what}.`);
  return a.id;
}
const notFound = (what: string) => new HttpError(404, `${what} not found`);

export function commit() {
  const db = getDb();
  recompute(db);
  persist();
}

const str = (v: unknown) => (v == null ? undefined : String(v).trim() || undefined);
const n = (v: unknown, d = 0) => (v === '' || v == null || Number.isNaN(Number(v)) ? d : Number(v));

/** Largest amount the books accept (MySQL keeps 2 decimals; whole rupees stay exact in JavaScript well past this). */
export const MAX_AMOUNT = 999_999_999_999.99;
/**
 * A number typed by the user. Text such as "abc" is an error, never a silent zero.
 * Empty values give `empty` (or are required when it is not set).
 */
export function numField(v: unknown, label: string, o: { empty?: number; min?: number; max?: number } = {}): number {
  if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) {
    if (o.empty !== undefined) return o.empty;
    throw bad(`${label} is required`);
  }
  const x = typeof v === 'number' ? v : typeof v === 'string' && /^\s*-?(\d+(,\d{2,3})*|\d*)(\.\d+)?\s*$/.test(v) ? Number(v.replace(/,/g, '')) : NaN;
  if (!Number.isFinite(x)) throw bad(`${label} must be a valid number`);
  if (o.min !== undefined && x < o.min) throw bad(o.min === 0 ? `${label} cannot be negative` : `${label} must be at least ${o.min}`);
  if (Math.abs(x) > (o.max ?? MAX_AMOUNT)) throw bad(`${label} is too large. The maximum is ${(o.max ?? MAX_AMOUNT).toLocaleString('en-IN')}`);
  return x;
}

// ================================================================== contacts

export function contactName(db: Database, id?: string) {
  return db.contacts.find((c) => c.id === id)?.displayName ?? '';
}

export function getContact(id: string) {
  const c = getDb().contacts.find((x) => x.id === id);
  if (!c) throw notFound('Contact');
  return c;
}

/**
 * Outstanding receivable/payable and unused credits of a contact, in the contact's currency (every
 * transaction of a contact is in its currency) and in INR at each transaction's own rate. The opening
 * balance is always entered in INR, so it is part of the INR figures only for foreign-currency contacts.
 */
export function contactSummary(c: Contact) {
  const db = getDb();
  const sales = c.kind === 'customer';
  const code = contactCurrency(c);
  const foreign = code !== 'INR';
  const docs = db.docs.filter((d) => d.contactId === c.id);
  const open = docs.filter((d) => d.kind === (sales ? 'invoice' : 'bill') && d.status !== 'void' && !isUnposted(d.status));
  const credits = docs.filter((d) => d.kind === (sales ? 'credit_note' : 'vendor_credit') && d.status === 'open');
  const pays = (sales ? db.paymentsReceived : db.paymentsMade).filter((p) => p.contactId === c.id && p.status === 'paid');
  const fc = (xs: { balance?: number; unusedAmount?: number }[]) => xs.reduce((a, x) => a + (x.balance ?? x.unusedAmount ?? 0), 0);
  const inBase = (xs: ({ balance?: number; unusedAmount?: number } & { currencyCode?: string; exchangeRate?: number })[]) => xs.reduce((a, x) => a + toBase(x.balance ?? x.unusedAmount ?? 0, fxOf(x).rate), 0);
  const opening = c.openingBalance || 0;
  const outstanding = round2(fc(open) + (foreign ? 0 : opening));
  const unusedCredits = round2(fc(pays.map((p) => ({ unusedAmount: p.unusedAmount }))) + fc(credits));
  const baseOutstanding = round2(inBase(open) + opening);
  const baseUnusedCredits = round2(inBase(pays.map((p) => ({ unusedAmount: p.unusedAmount, currencyCode: p.currencyCode, exchangeRate: p.exchangeRate }))) + inBase(credits));
  return { currencyCode: code, outstanding, unusedCredits, baseOutstanding, baseUnusedCredits };
}


export function upsertContact(body: Partial<Contact>, id?: string): Contact {
  const db = getDb();
  const existing = id ? getContact(id) : undefined;
  const displayName = str(body.displayName) ?? existing?.displayName;
  if (!displayName) throw bad('Display Name is required');
  const kind = (body.kind ?? existing?.kind) as Contact['kind'];
  if (kind !== 'customer' && kind !== 'vendor') throw bad('Contact kind must be client or supplier');
  if (db.contacts.some((c) => c.kind === kind && c.displayName.toLowerCase() === displayName.toLowerCase() && c.id !== id)) {
    throw bad(`A ${kind} with the display name "${displayName}" already exists`);
  }
  // email addresses must be usable (they receive invoices, statements and portal invitations)
  const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
  if (body.email !== undefined && body.email !== null && String(body.email).trim() && !EMAIL.test(String(body.email).trim())) throw bad(`"${String(body.email).trim()}" is not a valid email address`);
  if (body.email !== undefined && body.email !== null) body.email = String(body.email).trim() || undefined;
  for (const cp of body.contactPersons ?? []) if (cp?.email && !EMAIL.test(String(cp.email).trim())) throw bad(`Contact person email "${cp.email}" is not a valid email address`);
  const ts = now();
  const merged: Contact = {
    customerType: 'business',
    language: 'English',
    currencyCode: 'INR',
    paymentTerms: 'due_on_receipt',
    portalEnabled: false,
    billingAddress: {},
    shippingAddress: {},
    contactPersons: [],
    bankDetails: [],
    customFields: {},
    reportingTags: {},
    documents: [],
    status: 'active',
    createdAt: ts,
    ...existing,
    ...body,
    id: existing?.id ?? newId(kind === 'customer' ? 'cus' : 'ven'),
    kind,
    displayName,
    accountId: body.accountId ? checkAccount(body.accountId, kind === 'customer' ? 'Accounts Receivable' : 'Accounts Payable', kind === 'customer' ? ACCOUNT_RULES.receivable : ACCOUNT_RULES.payable) : existing?.accountId || (kind === 'customer' ? A.ar : A.ap),
    openingBalance: round2(n(body.openingBalance ?? existing?.openingBalance)),
    updatedAt: ts,
  } as Contact;
  if ((merged.documents?.length ?? 0) > 10) throw bad('You can upload a maximum of 10 documents');
  merged.currencyCode = String(merged.currencyCode || 'INR').toUpperCase();
  if (!isIsoCode(merged.currencyCode)) throw bad(`${merged.currencyCode} is not an ISO 4217 currency code`);
  if (!findCurrency(db, merged.currencyCode)) throw bad(`${merged.currencyCode} is not set up. Add it in Settings > Currencies first.`);
  if (merged.currencyCode !== 'INR' && merged.openingBalance) throw bad(`Opening balances are kept in INR. For a ${merged.currencyCode} ${kind === 'customer' ? 'client' : 'supplier'}, record the opening amount as a ${merged.currencyCode} ${kind === 'customer' ? 'invoice' : 'bill'} instead.`);
  if (existing && contactCurrency(existing) !== merged.currencyCode) {
    const used = db.docs.some((d) => d.contactId === existing.id && codeOf(d) !== merged.currencyCode) || db.paymentsReceived.some((p) => p.contactId === existing.id) || db.paymentsMade.some((p) => p.contactId === existing.id);
    if (used) throw bad(`${existing.displayName} already has transactions in ${contactCurrency(existing)}, so the currency cannot be changed to ${merged.currencyCode}. Create a separate ${kind === 'customer' ? 'client' : 'supplier'} for ${merged.currencyCode}.`);
  }
  if ((body.priceListId as unknown) === '' || body.priceListId === null) merged.priceListId = undefined;
  if (merged.priceListId && (kind !== 'customer' || !db.priceLists?.some((l) => l.id === merged.priceListId))) throw bad('Select a valid price list');
  if (merged.gstin) {
    merged.gstin = merged.gstin.trim().toUpperCase();
    if (!GSTIN_RE.test(merged.gstin)) throw bad('Enter a valid GSTIN (15 characters, e.g. 33ABCDE1234F1Z5)');
    merged.placeOfSupply = merged.placeOfSupply || stateFromGstin(merged.gstin);
  }
  if (merged.gstTreatment && treatmentNeedsGstin(merged.gstTreatment) && !merged.gstin) throw bad('GSTIN/UIN is required for this GST treatment');
  merged.contactPersons = (merged.contactPersons || []).map((p) => ({ ...p, id: p.id || newId('cp') }));
  merged.bankDetails = (merged.bankDetails || []).map((p) => ({ ...p, id: p.id || newId('bank') }));
  if (existing) Object.assign(existing, merged);
  else db.contacts.push(merged);
  logActivity(db, 'contact', merged.id, merged.id, existing ? `${cap(kind)} details updated` : `${cap(kind)} created`);
  return merged;
}

export function deleteContact(id: string) {
  const db = getDb();
  const c = getContact(id);
  const used =
    db.docs.some((d) => d.contactId === id) ||
    db.paymentsReceived.some((p) => p.contactId === id) ||
    db.paymentsMade.some((p) => p.contactId === id) ||
    db.expenses.some((e) => e.vendorId === id || e.customerId === id);
  if (used) throw bad(`${c.displayName} has transactions and cannot be deleted. Mark it as inactive instead.`);
  db.contacts = db.contacts.filter((x) => x.id !== id);
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// ================================================================== items

export function upsertItem(body: Partial<Item>, id?: string): Item {
  const db = getDb();
  const existing = id ? db.items.find((i) => i.id === id) : undefined;
  if (id && !existing) throw notFound('Item');
  const name = str(body.name) ?? existing?.name;
  if (!name) throw bad('Name is required');
  if (db.items.some((i) => i.name.toLowerCase() === name.toLowerCase() && i.id !== id)) throw bad(`An item named "${name}" already exists`);
  const sellable = body.sellable ?? existing?.sellable ?? true;
  const purchasable = body.purchasable ?? existing?.purchasable ?? true;
  if (sellable && (body.sellingPrice === undefined || body.sellingPrice === null || (body.sellingPrice as unknown) === '') && !existing) throw bad('Selling Price is required');
  if (purchasable && (body.costPrice === undefined || body.costPrice === null || (body.costPrice as unknown) === '') && !existing) throw bad('Cost Price is required');
  const ts = now();
  const item: Item = {
    type: 'goods',
    status: 'active',
    createdAt: ts,
    ...existing,
    ...body,
    id: existing?.id ?? newId('item'),
    name,
    sellable,
    purchasable,
    sellingPrice: round2(numField(body.sellingPrice ?? existing?.sellingPrice, 'Selling Price', { empty: 0, min: 0 })),
    costPrice: round2(numField(body.costPrice ?? existing?.costPrice, 'Cost Price', { empty: 0, min: 0 })),
    salesAccountId: body.salesAccountId || existing?.salesAccountId || A.sales,
    purchaseAccountId: body.purchaseAccountId || existing?.purchaseAccountId || A.cogs,
    updatedAt: ts,
  } as Item;
  delete (item as Partial<Item>).stockOnHand; // computed, never stored
  item.trackInventory = item.type === 'goods' && Boolean(item.trackInventory);
  if (item.trackInventory) {
    item.openingStock = round2(numField(item.openingStock, 'Opening Stock', { empty: 0, min: 0, max: 1e9 }));
    item.reorderLevel = item.reorderLevel == null || (item.reorderLevel as unknown) === '' ? undefined : round2(n(item.reorderLevel));
    if ((item.reorderLevel ?? 0) < 0) throw bad('Reorder level cannot be negative');
  } else if (existing?.trackInventory && db.inventoryAdjustments?.some((a) => a.lines.some((l) => l.itemId === item.id))) throw bad('This item has stock adjustments. Delete them before you stop tracking its stock.');
  if (item.taxPreference && item.taxPreference !== 'taxable') item.taxId = item.taxPreference;
  else if (item.taxId && !taxRate(item.taxId)) throw bad('Unknown tax rate');
  if (existing) Object.assign(existing, item);
  else db.items.push(item);
  return item;
}

export function deleteItem(id: string) {
  const db = getDb();
  if (db.docs.some((d) => d.lineItems.some((l) => l.itemId === id)) || db.inventoryAdjustments?.some((a) => a.lines.some((l) => l.itemId === id))) throw bad('This item is used in transactions and cannot be deleted. Mark it as inactive instead.');
  for (const l of db.priceLists ?? []) l.items = l.items.filter((x) => x.itemId !== id);
  db.items = db.items.filter((i) => i.id !== id);
}

// ================================================================== documents

/** The prefix and digit count of a document kind's auto number (Settings next to the number field). */
export function numberSeries(kind: DocKind) {
  const custom = getDb().organization.numberSeries?.[kind];
  return { prefix: custom?.prefix ?? DOC_META[kind].prefix, width: custom?.width ?? 5 };
}

export function nextNumber(kind: DocKind) {
  const { prefix, width } = numberSeries(kind);
  return peekNumber(kind, prefix, width);
}

/** Sets the prefix and the next number of a document kind's auto numbering. */
export function setNumberSeries(kind: DocKind, body: { prefix?: unknown; next?: unknown }) {
  if (!DOC_META[kind]) throw new HttpError(400, 'Unknown document type');
  const prefix = String(body.prefix ?? '').trim();
  const nextText = String(body.next ?? '').trim();
  if (prefix.length > 12) throw new HttpError(400, 'The prefix can be at most 12 characters');
  if (!/^\d{1,9}$/.test(nextText)) throw new HttpError(400, 'The next number must be digits only, such as 0026');
  const next = Number(nextText);
  if (next < 1) throw new HttpError(400, 'The next number must be 1 or more');
  const width = nextText.length;
  const number = `${prefix}${String(next).padStart(width, '0')}`;
  const db = getDb();
  if (db.docs.some((d) => d.kind === kind && d.number === number)) throw new HttpError(400, `${number} is already used. Choose a number that comes after your last ${DOC_META[kind].label.toLowerCase()}.`);
  db.organization.numberSeries = { ...(db.organization.numberSeries || {}), [kind]: { prefix, width } };
  db.counters[kind] = next - 1;
  return { prefix, width, number };
}

export function getDoc(id: string, kind?: DocKind) {
  const d = getDb().docs.find((x) => x.id === id && (!kind || x.kind === kind));
  if (!d) throw notFound(kind ? DOC_META[kind].label : 'Document');
  return d;
}

function normalizeLines(raw: Partial<LineItem>[] | undefined, side: 'sales' | 'purchase'): LineItem[] {
  const db = getDb();
  const lines = (raw || [])
    .filter((l) => str(l.name) || l.itemId)
    .map((l) => {
      const item = l.itemId ? db.items.find((i) => i.id === l.itemId) : undefined;
      return {
        id: l.id || newId('li'),
        itemId: item?.id,
        name: str(l.name) ?? item?.name ?? '',
        description: str(l.description),
        accountId: l.accountId ? checkAccount(l.accountId, `Account on line "${str(l.name) ?? item?.name ?? ''}"`, ACCOUNT_RULES.line) : side === 'sales' ? item?.salesAccountId || A.sales : item?.purchaseAccountId || A.cogs,
        quantity: numField(l.quantity, 'Quantity', { empty: 1, max: 1e9 }),
        unit: str(l.unit) ?? item?.unit,
        rate: round2(numField(l.rate, 'Rate', { empty: 0 })),
        discountPercent: numField(l.discountPercent, 'Discount', { empty: 0, min: 0, max: 100 }) || undefined,
        customerId: l.customerId || undefined,
        taxId: taxRate(l.taxId) ? l.taxId : l.taxId === '' ? undefined : item?.taxId,
        hsnSac: str(l.hsnSac) ?? item?.hsnSac,
        amount: 0,
      } satisfies LineItem;
    });
  return lines;
}

export type SaveMode = 'draft' | 'open' | 'send';

/** Keep only known custom fields of the module and enforce the mandatory ones. */
function cleanCustomFields(kind: DocKind, values?: Record<string, string>) {
  const out: Record<string, string> = {};
  for (const f of customFieldsFor(getDb().preferences, kind)) {
    if (!f.active) continue;
    const raw = values?.[f.id];
    const v = raw === undefined || raw === null ? '' : String(raw).trim();
    if (f.mandatory && !v) throw bad(`${f.label} is required`);
    if (v) out[f.id] = v;
  }
  return out;
}

export function saveDoc(kind: DocKind, body: Partial<TxnDoc>, mode: SaveMode = 'draft', id?: string): TxnDoc {
  const db = getDb();
  const meta = DOC_META[kind];
  if (!meta) throw bad(`Unknown document kind ${kind}`);
  const existing = id ? getDoc(id, kind) : undefined;
  if (existing?.locked) throw bad(`This ${meta.label.toLowerCase()} is locked. Unlock it to make changes.`);
  if (existing && ['void'].includes(existing.status)) throw bad(`A void ${meta.label.toLowerCase()} cannot be edited`);

  const contactId = body.contactId ?? existing?.contactId;
  const contact = db.contacts.find((c) => c.id === contactId);
  const expectedKind = meta.side === 'sales' ? 'customer' : 'vendor';
  if (!contact || contact.kind !== expectedKind) throw bad(`${expectedKind === 'customer' ? 'Client Name' : 'Supplier Name'} is required`);

  const date = str(body.date) ?? existing?.date ?? today();
  let number = str(body.number) ?? existing?.number;
  if (meta.recurring) {
    const profileName = str(body.profileName) ?? existing?.profileName;
    if (!profileName) throw bad('Profile Name is required');
    number = number || profileName;
    const r = body.repeatEvery ?? existing?.repeatEvery;
    if (!r || !r.unit || !(n(r.n) > 0)) throw bad('Repeat Every is required');
  }
  if (!number) number = nextNumber(kind);
  if (!meta.recurring && db.docs.some((d) => d.kind === kind && d.number === number && d.id !== id && (kind !== 'bill' || d.contactId === contactId))) {
    throw bad(`${meta.numberLabel} ${number} already exists`);
  }
  const lineItems = normalizeLines(body.lineItems ?? existing?.lineItems, meta.side);
  if (!lineItems.length) throw bad('Add at least one item to the item table');
  if (lineItems.some((l) => l.quantity <= 0)) throw bad('Quantity must be greater than zero');
  if ((body.attachments ?? existing?.attachments ?? []).length > 10) throw bad('You can attach a maximum of 10 files');
  const customFields = cleanCustomFields(kind, body.customFields ?? existing?.customFields);

  const ts = now();
  const paymentTerms = body.paymentTerms ?? existing?.paymentTerms ?? contact.paymentTerms;
  // currency follows the contact; the rate is fixed on creation and changes only when confirmed
  const appliedTo = existing && ((existing.amountPaid || 0) > 0.004 || existing.creditApplications.length || existing.refunds.length || db.docs.some((c) => c.creditApplications.some((a) => a.invoiceId === existing.id)))
    ? 'payments, credits or refunds are applied to it'
    : undefined;
  const fx = resolveFx(db, { label: meta.label.toLowerCase(), contact, body: body as TxnDoc & { confirmRateChange?: unknown }, existing, date, applied: appliedTo });
  delete (body as Record<string, unknown>).confirmRateChange;
  const doc: TxnDoc = {
    creditApplications: [],
    refunds: [],
    attachments: [],
    locked: false,
    createdAt: ts,
    status: meta.initialStatus,
    ...existing,
    ...body,
    id: existing?.id ?? newId(kind.split('_').map((s) => s[0]).join('') + 'x'),
    kind,
    number,
    contactId: contact.id,
    date,
    paymentTerms,
    lineItems,
    discountPercent: n(body.discountPercent ?? existing?.discountPercent),
    tdsRate: n(body.tdsRate ?? existing?.tdsRate),
    tcsRate: n(body.tcsRate ?? existing?.tcsRate),
    adjustment: round2(n(body.adjustment ?? existing?.adjustment)),
    accountId: body.accountId && body.accountId !== existing?.accountId ? checkAccount(body.accountId, meta.side === 'sales' ? 'Accounts Receivable' : 'Accounts Payable', meta.side === 'sales' ? ACCOUNT_RULES.receivable : ACCOUNT_RULES.payable) : existing?.accountId || contact.accountId || (meta.side === 'sales' ? A.ar : A.ap),
    billingAddress: body.billingAddress ?? existing?.billingAddress ?? contact.billingAddress,
    shippingAddress: body.shippingAddress ?? existing?.shippingAddress ?? contact.shippingAddress,
    emailRecipients: body.emailRecipients ?? existing?.emailRecipients ?? (contact.email ? [contact.email] : []),
    customFields,
    currencyCode: fx.currencyCode,
    exchangeRate: fx.exchangeRate,
    updatedAt: ts,
    // approval records come from the approval actions only, never from the form
    createdById: existing ? existing.createdById : approverOf()?.id,
    submittedById: existing?.submittedById,
    approvedBy: existing?.approvedBy,
    approvedById: existing?.approvedById,
    approvedAt: existing?.approvedAt,
    approvalHistory: existing?.approvalHistory,
    rejection: existing?.rejection,
  } as TxnDoc;
  delete (doc as Partial<TxnDoc>).baseTotal;
  delete (doc as Partial<TxnDoc>).baseBalance;
  // GST: defaults come from the contact (source of supply) and the organization (destination)
  if (meta.side === 'purchase') {
    doc.gstTreatment = doc.gstTreatment || contact.gstTreatment || (contact.gstin ? 'registered_business' : undefined);
    doc.gstin = str(doc.gstin) ?? contact.gstin;
    doc.destinationOfSupply = doc.destinationOfSupply || db.organization.state;
    doc.sourceOfSupply = doc.sourceOfSupply || contact.placeOfSupply || stateFromGstin(contact.gstin) || db.organization.state;
    doc.reverseCharge = Boolean(doc.reverseCharge);
    doc.taxInclusive = Boolean(doc.taxInclusive) && !doc.reverseCharge;
    if (doc.gstTreatment && treatmentNeedsGstin(doc.gstTreatment) && doc.gstin && !GSTIN_RE.test(doc.gstin)) throw bad('Enter a valid GSTIN (15 characters, e.g. 33ABCDE1234F1Z5)');
  } else {
    // sales: place of supply comes from the customer, the source is the organization's state
    doc.gstTreatment = doc.gstTreatment || contact.gstTreatment || (contact.gstin ? 'registered_business' : undefined);
    doc.gstin = str(doc.gstin) ?? contact.gstin;
    doc.sourceOfSupply = doc.sourceOfSupply || db.organization.state;
    doc.destinationOfSupply = doc.destinationOfSupply || contact.placeOfSupply || stateFromGstin(contact.gstin) || db.organization.state;
    doc.taxInclusive = Boolean(doc.taxInclusive);
  }
  // computed fields are never trusted from the client
  if (kind === 'invoice' || kind === 'bill') {
    if (!str(body.dueDate) && !existing?.dueDate) doc.dueDate = dueDateFor(date, paymentTerms);
    if (body.paymentTerms && body.paymentTerms !== existing?.paymentTerms && !body.dueDate) doc.dueDate = dueDateFor(date, paymentTerms);
    if (doc.dueDate && doc.date && doc.dueDate < doc.date) throw bad('Due Date cannot be earlier than the ' + meta.label.toLowerCase() + ' date');
  }
  if (meta.recurring) {
    doc.repeatEvery = { n: n(doc.repeatEvery!.n, 1), unit: doc.repeatEvery!.unit };
    doc.startOn = doc.startOn || date;
    doc.date = doc.startOn;
    if (!existing || existing.startOn !== doc.startOn) doc.nextDate = doc.startOn;
    if (doc.neverExpires) doc.endsOn = undefined;
  }
  // project link: the id is the source of truth, the name is kept for display and older documents
  if (body.projectId === null || body.projectId === '') {
    doc.projectId = undefined;
    doc.projectName = str(body.projectName);
  }
  if (doc.projectId) {
    const prj = db.projects.find((x) => x.id === doc.projectId);
    if (!prj) throw bad('Select a valid project');
    doc.projectName = prj.name;
  } else if (doc.projectName) doc.projectId = db.projects.find((x) => x.name === doc.projectName)?.id;
  if (doc.projectFee != null) doc.projectFee = round2(n(doc.projectFee));
  applyTotals(doc);
  if (doc.total < 0) throw bad('The total cannot be negative');
  if (doc.total > MAX_AMOUNT) throw bad(`The total is too large. The maximum is ${MAX_AMOUNT.toLocaleString('en-IN')}`);

  // status from save mode
  const approvals = approvalEnabled(db.preferences, kind);
  let submitted = false;
  if (meta.recurring) {
    doc.status = existing?.status ?? (body.status === 'stopped' ? 'stopped' : 'active');
  } else if (!existing || isUnposted(existing.status)) {
    if (mode === 'draft') doc.status = existing && existing.status !== 'draft' ? existing.status : 'draft';
    else if (approvals) {
      // "Save and Submit": goes (back) into the approval queue. Editing an approved
      // document sends it back for approval so the approver sees the final version.
      doc.status = 'pending_approval';
      submitted = existing?.status !== 'pending_approval';
    } else doc.status = POSTED_STATUS[kind] ?? doc.status;
  } else doc.status = existing.status; // posted documents change status through actions only
  if (mode === 'send' && !isUnposted(doc.status)) doc.sentAt = doc.sentAt || ts;

  // credits can't drop below what was already applied
  if ((kind === 'credit_note' || kind === 'vendor_credit') && existing) {
    const used = [...existing.creditApplications, ...existing.refunds].reduce((a, c) => a + c.amount, 0);
    if (doc.total + 0.004 < used) throw bad(`The total cannot be less than the credits already used (${money(used)})`);
  }
  if ((kind === 'invoice' || kind === 'bill') && existing && existing.amountPaid && doc.total + 0.004 < existing.amountPaid) {
    throw bad(`The total cannot be less than the amount already paid (${money(existing.amountPaid)})`);
  }

  const shortfall = stockShortfall(db, doc);
  if (shortfall) throw bad(shortfall);

  if (existing) Object.assign(existing, doc);
  else {
    db.docs.push(doc);
    if (!meta.recurring) {
      const series = numberSeries(kind);
      takeNumber(kind, series.prefix, number, series.width);
    }
  }
  // converted documents: mark the source
  if (!existing && kind === 'invoice' && doc.quoteId) {
    const q = db.docs.find((d) => d.id === doc.quoteId);
    if (q) logActivity(db, 'quote', q.id, q.contactId, `Estimate converted to invoice ${doc.number}`);
  }
  if (!existing && kind === 'sales_order' && doc.quoteId) {
    const q = db.docs.find((d) => d.id === doc.quoteId);
    if (q && q.status !== 'invoiced') q.status = 'accepted';
  }
  if (!existing && kind === 'bill' && doc.purchaseOrderId) {
    const po = db.docs.find((d) => d.id === doc.purchaseOrderId);
    if (po) logActivity(db, 'purchase_order', po.id, po.contactId, `Converted to bill ${doc.number}`);
  }
  logActivity(db, kind, doc.id, doc.contactId, `${meta.label} ${existing ? 'updated' : 'added'}`, `${meta.label} ${doc.number || doc.profileName} of amount ${describeAmount(doc.total, doc)} ${existing ? 'updated' : 'created'}`);
  if (fx.rateChanged) logActivity(db, kind, doc.id, doc.contactId, 'Exchange rate changed', `${rateLabel(doc.currencyCode!, fx.rateChanged.from)} changed to ${rateLabel(doc.currencyCode!, fx.rateChanged.to)} (confirmed by the user)`);
  if (submitted) logActivity(db, kind, doc.id, doc.contactId, `${meta.label} submitted for approval`, `${meta.label} ${doc.number} submitted for approval`);
  if (mode === 'send' && doc.sentAt === ts) logActivity(db, kind, doc.id, doc.contactId, `${meta.label} marked as sent`);
  return doc;
}

export function deleteDoc(id: string) {
  const db = getDb();
  const d = getDoc(id);
  if (d.locked) throw bad('This document is locked');
  if (d.kind === 'invoice' || d.kind === 'bill') {
    const paid = d.kind === 'invoice' ? db.paymentsReceived.some((p) => p.allocations.some((a) => a.docId === id)) : db.paymentsMade.some((p) => p.allocations.some((a) => a.docId === id));
    const credited = db.docs.some((c) => c.creditApplications.some((a) => a.invoiceId === id));
    if (paid || credited) throw bad(`Delete the payments and credits applied to this ${DOC_META[d.kind].label.toLowerCase()} first`);
  }
  if ((d.kind === 'credit_note' || d.kind === 'vendor_credit') && (d.creditApplications.length || d.refunds.length)) throw bad('Remove the applied credits and refunds first');
  if (d.kind === 'retainer_invoice' && db.paymentsReceived.some((p) => p.retainerInvoiceId === id && p.status !== 'void')) throw bad('Delete the advance payments recorded for this advance invoice first');
  db.docs = db.docs.filter((x) => x.id !== id);
  // detach links
  for (const x of db.docs) {
    if (x.quoteId === id) x.quoteId = undefined;
    if (x.salesOrderId === id) x.salesOrderId = undefined;
    if (x.deliveryChallanId === id) x.deliveryChallanId = undefined;
    if (x.purchaseOrderId === id) x.purchaseOrderId = undefined;
    if (x.recurringProfileId === id) x.recurringProfileId = undefined;
  }
  for (const e of db.expenses) if (e.invoiceId === id) {
    e.invoiceId = undefined;
    e.status = e.billable ? 'unbilled' : 'non_billable';
  }
  // billed time goes back to Unbilled
  for (const t of db.timeEntries) if (t.invoiceId === id) {
    t.invoiced = false;
    t.invoiceId = undefined;
  }
  logActivity(db, d.kind, d.id, d.contactId, `${DOC_META[d.kind].label} ${d.number} deleted`);
}

/** Build an unsaved document prefilled from another one (Convert to Invoice, Convert to Bill, Clone, ...). */
export function convertTemplate(sourceId: string, to: DocKind): Partial<TxnDoc> {
  const db = getDb();
  const src = getDoc(sourceId);
  const meta = DOC_META[to];
  if (src.kind !== to && approvalEnabled(db.preferences, src.kind) && needsApproval(src.status)) {
    throw bad(`Approve ${DOC_META[src.kind].label.toLowerCase()} ${src.number} before converting it`);
  }
  const toSide = meta.side;
  let contactId = src.contactId;
  if (DOC_META[src.kind].side !== toSide) {
    // sales order -> purchase order: pick the preferred vendor of the first item
    const vendor = src.lineItems.map((l) => db.items.find((i) => i.id === l.itemId)?.preferredVendorId).find(Boolean);
    contactId = vendor || '';
  }
  const prefs = db.preferences as Record<string, string>;
  const t: Partial<TxnDoc> = {
    kind: to,
    contactId,
    number: to === 'bill' ? '' : nextNumber(to),
    referenceNumber: src.number,
    orderNumber: src.kind === 'sales_order' ? src.number : src.orderNumber,
    date: today(),
    paymentTerms: src.paymentTerms,
    salesperson: src.salesperson,
    projectName: src.projectName,
    projectId: src.projectId,
    subject: src.subject,
    lineItems: src.lineItems.map((l) => {
      const item = db.items.find((i) => i.id === l.itemId);
      const crossSide = DOC_META[src.kind].side !== toSide;
      return {
        ...l,
        id: newId('li'),
        rate: crossSide ? item?.costPrice ?? l.rate : l.rate,
        accountId: crossSide ? (toSide === 'sales' ? item?.salesAccountId || A.sales : item?.purchaseAccountId || A.cogs) : l.accountId,
      };
    }),
    ...(DOC_META[src.kind].side === toSide
      ? { gstTreatment: src.gstTreatment, gstin: src.gstin, sourceOfSupply: src.sourceOfSupply, destinationOfSupply: src.destinationOfSupply, reverseCharge: src.reverseCharge, taxInclusive: src.taxInclusive }
      : {}),
    discountPercent: src.discountPercent,
    tdsRate: src.tdsRate,
    tcsRate: src.tcsRate,
    adjustment: src.adjustment,
    customerNotes: src.customerNotes,
    terms: src.terms,
    notes: src.notes,
    attachments: [],
  };
  if (src.kind === 'quote') t.quoteId = src.id;
  if (src.kind === 'sales_order') {
    t.salesOrderId = src.id;
    t.quoteId = src.quoteId;
  }
  if (src.kind === 'delivery_challan') t.deliveryChallanId = src.id;
  if (src.kind === 'purchase_order') t.purchaseOrderId = src.id;
  if (src.kind === 'invoice' && to === 'credit_note') t.invoiceId = src.id;
  if (to !== src.kind) {
    const defs = docDefaults(prefs, to);
    t.terms = t.terms || defs.terms;
    if (DOC_META[to].side === 'sales') t.customerNotes = t.customerNotes || defs.notes;
  }
  if (src.kind === to) {
    // clone
    t.referenceNumber = src.referenceNumber;
    t.quoteId = undefined;
    t.salesOrderId = undefined;
    t.profileName = src.profileName ? `${src.profileName} (copy)` : undefined;
    t.repeatEvery = src.repeatEvery;
    t.neverExpires = src.neverExpires;
    t.startOn = today();
    t.billingAddress = src.billingAddress;
    t.shippingAddress = src.shippingAddress;
    t.challanType = src.challanType;
    t.deliveryMethod = src.deliveryMethod;
    t.expiryDate = src.expiryDate;
  }
  return t;
}

const SIMPLE_STATUS: Record<string, Partial<Record<DocKind, string>>> = {
  mark_sent: { quote: 'sent', invoice: 'open', retainer_invoice: 'sent', purchase_order: 'issued', sales_order: 'confirmed' },
  accept: { quote: 'accepted' },
  decline: { quote: 'declined' },
  confirm: { sales_order: 'confirmed' },
  convert_to_open: { delivery_challan: 'open', credit_note: 'open', vendor_credit: 'open', bill: 'open', invoice: 'open' },
  mark_delivered: { delivery_challan: 'delivered' },
  revert_to_open: { delivery_challan: 'open' },
  void: { invoice: 'void', retainer_invoice: 'void', bill: 'void', credit_note: 'void', vendor_credit: 'void', sales_order: 'void', delivery_challan: 'void' },
  cancel: { purchase_order: 'cancelled' },
  reopen: { purchase_order: 'issued' },
  stop: { recurring_invoice: 'stopped', recurring_bill: 'stopped' },
  resume: { recurring_invoice: 'active', recurring_bill: 'active' },
  revert_to_draft: { quote: 'draft', retainer_invoice: 'draft', delivery_challan: 'draft', invoice: 'draft', bill: 'draft', sales_order: 'draft', purchase_order: 'draft', credit_note: 'draft', vendor_credit: 'draft' },
};

/** The signed-in team member, if any (set by the sign-in module; undefined in tests without sign-in). */
let approverOf: () => { id: string; name: string; role: string } | undefined = () => undefined;
export function setApprovalUser(fn: typeof approverOf) {
  approverOf = fn;
}

/**
 * Separation of duties: the person who created or submitted a document cannot approve or reject it.
 * The only exception is an organization with a single person who can approve (no other active Admin
 * or Staff member), who would otherwise never be able to approve anything.
 */
function assertCanApprove(d: TxnDoc, label: string) {
  const me = approverOf();
  if (!me) return; // sign-in turned off
  if (me.role !== 'Admin' && me.role !== 'Staff') throw new HttpError(403, `Your role cannot approve ${label}s`);
  const own = (d.submittedById && d.submittedById === me.id) || (d.createdById && d.createdById === me.id);
  if (!own) return;
  const others = getDb().users.some((u) => u.id !== me.id && u.status === 'active' && u.passwordHash && (u.role === 'Admin' || u.role === 'Staff'));
  if (others) throw new HttpError(403, `You cannot approve or reject a ${label} you created or submitted. Ask another Admin or Staff member to approve it.`);
}
const approvalStep = (d: TxnDoc, action: 'submitted' | 'approved' | 'rejected', reason?: string) => {
  const me = approverOf();
  const step = { action, userId: me?.id, userName: me?.name ?? getDb().organization.name, at: now(), reason };
  d.approvalHistory = [...(d.approvalHistory ?? []), step];
  return step;
};

export function docAction(id: string, action: string, body: Record<string, unknown> = {}) {
  const db = getDb();
  const d = getDoc(id);
  const meta = DOC_META[d.kind];
  const lockFree = ['lock', 'unlock'];
  if (d.locked && !lockFree.includes(action)) throw bad(`This ${meta.label.toLowerCase()} is locked`);

  // ---- approval workflow
  const approvals = approvalEnabled(db.preferences, d.kind);
  const kindLabel = meta.label.toLowerCase();
  switch (action) {
    case 'submit_for_approval':
      if (!APPROVAL_KINDS.includes(d.kind)) break;
      if (!approvals) throw bad(`Approvals are turned off for ${meta.plural.toLowerCase()}. Turn them on in Settings > Approvals.`);
      if (d.status !== 'draft' && d.status !== 'rejected') throw bad(`Only draft or rejected ${meta.plural.toLowerCase()} can be submitted for approval`);
      d.status = 'pending_approval';
      d.rejection = undefined;
      d.submittedById = approverOf()?.id;
      approvalStep(d, 'submitted');
      logActivity(db, d.kind, d.id, d.contactId, `${meta.label} submitted for approval`, `${meta.label} ${d.number} submitted for approval`);
      return d;
    case 'approve':
      if (!APPROVAL_KINDS.includes(d.kind)) break;
      if (d.status !== 'draft' && d.status !== 'pending_approval') throw bad(`Only draft or pending ${meta.plural.toLowerCase()} can be approved`);
      assertCanApprove(d, kindLabel);
      {
        const step = approvalStep(d, 'approved');
        d.status = 'approved';
        d.rejection = undefined;
        d.approvedAt = step.at;
        d.approvedBy = step.userName;
        d.approvedById = step.userId;
      }
      logActivity(db, d.kind, d.id, d.contactId, `${meta.label} approved`, `${meta.label} ${d.number} approved`);
      return d;
    case 'reject': {
      if (!APPROVAL_KINDS.includes(d.kind)) break;
      if (d.status !== 'pending_approval') throw bad(`Only ${meta.plural.toLowerCase()} pending approval can be rejected`);
      assertCanApprove(d, kindLabel);
      const reason = str(body.reason);
      const step = approvalStep(d, 'rejected', reason);
      d.status = 'rejected';
      d.rejection = { reason, at: step.at, by: step.userName, byId: step.userId };
      logActivity(db, d.kind, d.id, d.contactId, `${meta.label} rejected`, reason ? `Reason: ${reason}` : `${meta.label} ${d.number} rejected`);
      return d;
    }
  }
  // with approvals on, a document must be approved before it is sent, confirmed or opened
  if (approvals && needsApproval(d.status) && ['mark_sent', 'confirm', 'convert_to_open', 'accept', 'decline'].includes(action)) {
    throw bad(`This ${kindLabel} has to be approved first`);
  }

  const target = SIMPLE_STATUS[action]?.[d.kind];
  if (target) {
    if (action === 'void') {
      if (d.kind === 'retainer_invoice' && db.paymentsReceived.some((p) => p.status === 'paid' && p.retainerInvoiceId === d.id)) throw bad('Delete the advance payments recorded for this advance invoice before voiding it');
      if (d.kind === 'invoice' && db.paymentsReceived.some((p) => p.status === 'paid' && p.allocations.some((a) => a.docId === d.id))) throw bad('Delete the payments recorded for this invoice before voiding it');
      if (d.kind === 'bill' && db.paymentsMade.some((p) => p.status === 'paid' && p.allocations.some((a) => a.docId === d.id))) throw bad('Delete the payments recorded for this bill before voiding it');
      if (db.docs.some((c) => c.creditApplications.some((a) => a.invoiceId === d.id))) throw bad('Remove the credits applied to this document before voiding it');
      if ((d.kind === 'credit_note' || d.kind === 'vendor_credit') && (d.creditApplications.length || d.refunds.length)) throw bad('Remove applied credits and refunds before voiding');
      // a void invoice no longer bills its time: the entries go back to Unbilled
      if (d.kind === 'invoice')
        for (const t of db.timeEntries)
          if (t.invoiceId === d.id) {
            t.invoiced = false;
            t.invoiceId = undefined;
          }
    }
    if (action === 'revert_to_draft' && (d.amountPaid || 0) > 0) throw bad('Documents with payments cannot be reverted to draft');
    if (action === 'revert_to_draft' && (d.kind === 'credit_note' || d.kind === 'vendor_credit') && (d.creditApplications.length || d.refunds.length)) throw bad('Remove applied credits and refunds first');
    if (action === 'resume' && d.status === 'expired') throw bad('This profile has expired. Edit the end date to resume it.');
    const shortfall = stockShortfall(db, { ...d, status: target });
    if (shortfall) throw bad(shortfall);
    d.status = target;
    if (action === 'mark_sent') d.sentAt = d.sentAt || now();
    if (action === 'resume' && d.nextDate && d.nextDate < today()) d.nextDate = today();
    logActivity(db, d.kind, d.id, d.contactId, `${meta.label} ${action.replace(/_/g, ' ')}`, `${meta.label} ${d.number} status changed to ${target.toUpperCase()}`);
    return d;
  }
  switch (action) {
    case 'lock':
    case 'unlock':
      d.locked = action === 'lock';
      logActivity(db, d.kind, d.id, d.contactId, `${meta.label} ${action}ed`);
      return d;
    case 'fulfill':
    case 'undo_fulfillment':
      if (d.kind !== 'sales_order') break;
      d.shipmentStatus = action === 'fulfill' ? 'fulfilled' : 'pending';
      logActivity(db, d.kind, d.id, d.contactId, action === 'fulfill' ? 'Sales order marked as fulfilled' : 'Fulfillment undone');
      return d;
    case 'cancel_items':
      if (d.kind !== 'sales_order') break;
      {
        const ids = (body.lineIds as string[]) || [];
        if (!ids.length) throw bad('Select the items to cancel');
        d.lineItems = d.lineItems.filter((l) => !ids.includes(l.id));
        if (!d.lineItems.length) d.status = 'void';
        applyTotals(d);
        logActivity(db, d.kind, d.id, d.contactId, `${ids.length} item(s) cancelled`);
      }
      return d;
    case 'mark_received':
      if (d.kind !== 'purchase_order') break;
      d.received = true;
      logActivity(db, d.kind, d.id, d.contactId, 'Goods marked as received');
      return d;
    case 'write_off': {
      if (d.kind !== 'invoice') break;
      if (!['open', 'sent', 'overdue', 'due_today', 'partially_paid'].includes(d.status)) throw bad('Only unpaid invoices can be written off');
      d.writeOff = { amount: d.balance, date: str(body.date) ?? today(), reason: str(body.reason) };
      logActivity(db, d.kind, d.id, d.contactId, `Invoice written off for ${money(d.balance)}`);
      return d;
    }
    case 'cancel_write_off':
      d.writeOff = undefined;
      logActivity(db, d.kind, d.id, d.contactId, 'Write off cancelled');
      return d;
    case 'stop_reminders':
    case 'enable_reminders':
      d.remindersStopped = action === 'stop_reminders';
      return d;
    case 'expected_payment_date':
      d.expectedPaymentDate = str(body.date);
      logActivity(db, d.kind, d.id, d.contactId, `Expected payment date set to ${d.expectedPaymentDate ?? 'none'}`);
      return d;
    case 'create_child': {
      if (!meta.recurring) break;
      const child = makeDocFromProfile(d, today());
      child.manuallyAdded = true;
      db.docs.push(child);
      logActivity(db, d.kind, d.id, d.contactId, `${DOC_META[child.kind].label} ${child.number} manually created from the profile`);
      return child;
    }
  }
  throw bad(`Action "${action}" is not available for ${meta.plural.toLowerCase()}`);
}


/** Apply credit note / vendor credit to open invoices / bills. */
export function applyCredits(id: string, apps: { invoiceId: string; amount: number }[]) {
  const db = getDb();
  const c = getDoc(id);
  if (c.kind !== 'credit_note' && c.kind !== 'vendor_credit') throw bad('Only credit notes can be applied');
  if (c.status !== 'open') throw bad('Only open credits can be applied');
  const targetKind = c.kind === 'credit_note' ? 'invoice' : 'bill';
  const clean = apps.filter((a) => n(a.amount) > 0);
  const totalApply = round2(clean.reduce((s, a) => s + n(a.amount), 0));
  if (totalApply > c.balance + 0.004) throw bad(`Amount to credit (${moneyIn(totalApply, codeOf(c))}) exceeds the available credits (${moneyIn(c.balance, codeOf(c))})`);
  for (const a of clean) {
    const inv = getDoc(a.invoiceId, targetKind);
    if (inv.contactId !== c.contactId) throw bad('Credits can only be applied to the same contact');
    assertSameCurrency(c, c.number, inv, inv.number);
    if (n(a.amount) > inv.balance + 0.004) throw bad(`${inv.number}: amount exceeds the balance due (${moneyIn(inv.balance, codeOf(inv))})`);
    c.creditApplications.push({ id: newId('ca'), invoiceId: inv.id, amount: round2(n(a.amount)), date: today() });
    logActivity(db, targetKind, inv.id, inv.contactId, `Credits of ${money(a.amount)} applied from ${c.number}`);
  }
  return c;
}

export function removeCreditApplication(id: string, appId: string) {
  const c = getDoc(id);
  c.creditApplications = c.creditApplications.filter((a) => a.id !== appId);
  if (c.status === 'closed') c.status = 'open';
  return c;
}

/** A refund is always in the currency of the payment or credit it refunds, at the rate on the refund date. */
function validRefund(body: Partial<Refund> & { currencyCode?: string }, available: number, parent: { currencyCode?: string }): Refund {
  const code = codeOf(parent);
  if (body.currencyCode && String(body.currencyCode).toUpperCase() !== code) throw bad(`Currency mismatch: the refund must be in ${code}, the currency of the original transaction`);
  const amount = round2(numField(body.amount, 'Amount', { empty: 0 }));
  if (amount <= 0) throw bad('Enter a valid refund amount');
  if (amount > available + 0.004) throw bad(`Refund amount cannot exceed ${moneyIn(available, code)}`);
  if (!body.accountId) throw bad('From Account is required');
  checkAccount(body.accountId, 'From Account', ACCOUNT_RULES.depositTo);
  if (!body.date) throw bad('Refunded On date is required');
  const exchangeRate = refundRate(getDb(), code, body.date, body.exchangeRate);
  return { id: newId('rf'), amount, exchangeRate, date: body.date, mode: body.mode || 'Cash', referenceNumber: str(body.referenceNumber), accountId: body.accountId, description: str(body.description) };
}

export function refundCredit(id: string, body: Partial<Refund>) {
  const db = getDb();
  const c = getDoc(id);
  if (c.kind !== 'credit_note' && c.kind !== 'vendor_credit') throw bad('Refunds are only available for credits');
  if (c.status !== 'open') throw bad('Only open credits can be refunded');
  const r = validRefund(body, c.balance, c);
  c.refunds.push(r);
  logActivity(db, c.kind, c.id, c.contactId, `Refund of ${money(r.amount)} recorded`);
  return c;
}

// ================================================================== payments received

export function savePaymentReceived(body: Partial<PaymentReceived>, id?: string): PaymentReceived {
  const db = getDb();
  const existing = id ? db.paymentsReceived.find((p) => p.id === id) : undefined;
  if (id && !existing) throw notFound('Payment');
  if (existing?.locked) throw bad('This payment is locked');
  const contactId = body.contactId ?? existing?.contactId;
  const contact = db.contacts.find((c) => c.id === contactId && c.kind === 'customer');
  if (!contact) throw bad('Client Name is required');
  const amount = round2(numField(body.amount ?? existing?.amount, 'Amount', { empty: 0 }));
  if (amount <= 0) throw bad('Amount Received must be greater than zero');
  const depositToAccountId = body.depositToAccountId ?? existing?.depositToAccountId;
  if (!depositToAccountId) throw bad('Deposit To is required');
  checkAccount(depositToAccountId, 'Deposit To', ACCOUNT_RULES.depositTo);
  const tdsDeducted = Boolean(body.tdsDeducted ?? existing?.tdsDeducted);
  const tdsAmount = tdsDeducted ? round2(n(body.tdsAmount ?? existing?.tdsAmount)) : 0;
  const bankCharges = round2(n(body.bankCharges ?? existing?.bankCharges));
  if (bankCharges > amount) throw bad('Bank charges cannot exceed the amount received');
  const allocations = (body.allocations ?? existing?.allocations ?? []).filter((a) => n(a.amount) > 0).map((a) => ({ docId: a.docId, amount: round2(n(a.amount)) }));
  const used = round2(allocations.reduce((s, a) => s + a.amount, 0));
  if (used > amount + tdsAmount + 0.004) throw bad(`The amount applied to invoices (${money(used)}) exceeds the amount received (${money(amount + tdsAmount)})`);
  const payDate = str(body.date) ?? existing?.date ?? today();
  const pfx = resolveFx(db, { label: 'payment', contact, body: body as PaymentReceived & { confirmRateChange?: unknown }, existing, date: payDate, applied: existing?.refunds.length ? 'refunds are recorded against it' : undefined });
  delete (body as Record<string, unknown>).confirmRateChange;
  for (const a of allocations) {
    const inv = getDoc(a.docId, 'invoice');
    if (inv.contactId !== contact.id) throw bad('Payments can only be applied to invoices of the same client');
    assertSameCurrency(pfx, 'the payment', inv, `invoice ${inv.number}`);
    if (isUnposted(inv.status) || inv.status === 'void') throw bad(`${inv.number} is ${inv.status.replace(/_/g, ' ')} and cannot receive payments`);
    const prev = existing?.allocations.find((x) => x.docId === a.docId)?.amount ?? 0;
    if (a.amount > inv.balance + (existing?.status === 'paid' ? prev : 0) + 0.004) throw bad(`${inv.number}: payment exceeds the balance due`);
  }
  // advance against an advance invoice: held as client credit, applied to invoices later
  const retainerInvoiceId = body.retainerInvoiceId === null ? undefined : str(body.retainerInvoiceId) ?? existing?.retainerInvoiceId;
  if (retainerInvoiceId) {
    const ri = getDoc(retainerInvoiceId, 'retainer_invoice');
    if (ri.contactId !== contact.id) throw bad('The advance invoice belongs to another client');
    assertSameCurrency(pfx, 'the payment', ri, `advance invoice ${ri.number}`);
    if (isUnposted(ri.status) || ri.status === 'void') throw bad(`${ri.number} is ${ri.status.replace(/_/g, ' ')}. Send it before recording the advance.`);
    const others = db.paymentsReceived.filter((x) => x.retainerInvoiceId === ri.id && x.status === 'paid' && x.id !== id).reduce((s, x) => s + x.amount + (x.tdsDeducted ? x.tdsAmount : 0), 0);
    if (amount + tdsAmount > ri.total - others + 0.004) throw bad(`${ri.number}: the advance exceeds the amount still due (${money(round2(ri.total - others))})`);
  }
  const number = str(body.number) ?? existing?.number ?? peekNumber('payment_received', '', 1);
  if (db.paymentsReceived.some((p) => p.number === number && p.id !== id)) throw bad(`Payment #${number} already exists`);
  const ts = now();
  const p: PaymentReceived = {
    mode: 'Cash',
    attachments: [],
    sendThankYou: false,
    refunds: [],
    locked: false,
    createdAt: ts,
    usedAmount: 0,
    refundedAmount: 0,
    unusedAmount: 0,
    ...existing,
    ...body,
    id: existing?.id ?? newId('pmt'),
    number,
    contactId: contact.id,
    amount,
    bankCharges,
    date: payDate,
    currencyCode: pfx.currencyCode,
    exchangeRate: pfx.exchangeRate,
    depositToAccountId,
    tdsDeducted,
    tdsAmount,
    allocations,
    retainerInvoiceId,
    status: (body.status as PaymentReceived['status']) ?? existing?.status ?? 'paid',
    updatedAt: ts,
  } as PaymentReceived;
  if ((p.attachments?.length ?? 0) > 5) throw bad('You can attach a maximum of 5 files');
  const refunded = p.refunds.reduce((s, r) => s + r.amount, 0);
  if (used + refunded > amount + tdsAmount + 0.004) throw bad('The amount is less than what has been applied and refunded');
  if (existing) Object.assign(existing, p);
  else {
    db.paymentsReceived.push(p);
    const m = Number(number);
    if (Number.isFinite(m) && m > (db.counters.payment_received || 0)) db.counters.payment_received = m;
  }
  for (const a of allocations) {
    const inv = getDoc(a.docId);
    logActivity(db, 'invoice', inv.id, inv.contactId, `Payment of ${money(a.amount)} recorded`, `Payment #${number} via ${p.mode}`);
  }
  if (retainerInvoiceId && !existing) {
    const ri = getDoc(retainerInvoiceId);
    logActivity(db, 'retainer_invoice', ri.id, ri.contactId, `Advance of ${money(amount)} received`, `Payment #${number} via ${p.mode}. Kept as client credit until it is applied to invoices.`);
  }
  logActivity(db, 'payment_received', p.id, p.contactId, existing ? 'Payment updated' : 'Payment recorded', `${describeAmount(amount, p)} received via ${p.mode}`);
  if (pfx.rateChanged) logActivity(db, 'payment_received', p.id, p.contactId, 'Exchange rate changed', `${rateLabel(p.currencyCode!, pfx.rateChanged.from)} changed to ${rateLabel(p.currencyCode!, pfx.rateChanged.to)} (confirmed by the user)`);
  return p;
}

export function paymentReceivedAction(id: string, action: string, body: Record<string, unknown> = {}) {
  const db = getDb();
  const p = db.paymentsReceived.find((x) => x.id === id);
  if (!p) throw notFound('Payment');
  if (p.locked && !['lock', 'unlock'].includes(action)) throw bad('This payment is locked');
  switch (action) {
    case 'void':
      p.status = 'void';
      p.allocations = [];
      break;
    case 'mark_paid':
      p.status = 'paid';
      break;
    case 'lock':
    case 'unlock':
      p.locked = action === 'lock';
      break;
    case 'refund': {
      if (p.status !== 'paid') throw bad('Only paid payments can be refunded');
      p.refunds.push(validRefund(body as Partial<Refund>, p.unusedAmount, p));
      break;
    }
    case 'apply': {
      // apply unused amount to invoices: body.allocations [{docId, amount}]
      const add = (body.allocations as { docId: string; amount: number }[]) || [];
      const merged = [...p.allocations];
      for (const a of add) {
        const cur = merged.find((m) => m.docId === a.docId);
        if (cur) cur.amount = round2(cur.amount + n(a.amount));
        else merged.push({ docId: a.docId, amount: round2(n(a.amount)) });
      }
      return savePaymentReceived({ allocations: merged }, p.id);
    }
    default:
      throw bad(`Unknown action ${action}`);
  }
  logActivity(db, 'payment_received', p.id, p.contactId, `Payment ${action.replace(/_/g, ' ')}`);
  return p;
}

// ================================================================== payments made

export function savePaymentMade(body: Partial<PaymentMade>, id?: string): PaymentMade {
  const db = getDb();
  const existing = id ? db.paymentsMade.find((p) => p.id === id) : undefined;
  if (id && !existing) throw notFound('Payment');
  const contactId = body.contactId ?? existing?.contactId;
  const vendor = db.contacts.find((c) => c.id === contactId && c.kind === 'vendor');
  if (!vendor) throw bad('Supplier Name is required');
  const amount = round2(numField(body.amount ?? existing?.amount, 'Amount', { empty: 0 }));
  if (amount <= 0) throw bad('Supplier Payment must be greater than zero');
  const type = (body.type ?? existing?.type ?? 'bill_payment') as PaymentMade['type'];
  const paidThroughAccountId = body.paidThroughAccountId ?? existing?.paidThroughAccountId;
  if (!paidThroughAccountId) throw bad('Paid Through is required');
  checkAccount(paidThroughAccountId, 'Paid Through', ACCOUNT_RULES.paidThrough);
  const allocations = type === 'vendor_advance' ? [] : (body.allocations ?? existing?.allocations ?? []).filter((a) => n(a.amount) > 0).map((a) => ({ docId: a.docId, amount: round2(n(a.amount)) }));
  const used = round2(allocations.reduce((s, a) => s + a.amount, 0));
  if (used > amount + 0.004) throw bad(`The amount applied to bills (${money(used)}) exceeds the payment (${money(amount)})`);
  const payDate = str(body.date) ?? existing?.date ?? today();
  const pfx = resolveFx(db, { label: 'payment', contact: vendor, body: body as PaymentMade & { confirmRateChange?: unknown }, existing, date: payDate, applied: existing?.refunds?.length ? 'refunds are recorded against it' : undefined });
  delete (body as Record<string, unknown>).confirmRateChange;
  for (const a of allocations) {
    const bill = getDoc(a.docId, 'bill');
    if (bill.contactId !== vendor.id) throw bad('Payments can only be applied to bills of the same supplier');
    assertSameCurrency(pfx, 'the payment', bill, `bill ${bill.number}`);
    if (isUnposted(bill.status) || bill.status === 'void') throw bad(`${bill.number} is ${bill.status.replace(/_/g, ' ')}`);
    const prev = existing?.allocations.find((x) => x.docId === a.docId)?.amount ?? 0;
    if (a.amount > bill.balance + prev + 0.004) throw bad(`${bill.number}: payment exceeds the balance due`);
  }
  const number = str(body.number) ?? existing?.number ?? peekNumber('payment_made', '', 1);
  if (db.paymentsMade.some((p) => p.number === number && p.id !== id)) throw bad(`Payment #${number} already exists`);
  const ts = now();
  const p: PaymentMade = {
    mode: 'Cash',
    attachments: [],
    status: 'paid',
    createdAt: ts,
    usedAmount: 0,
    unusedAmount: 0,
    ...existing,
    ...body,
    id: existing?.id ?? newId('pm'),
    type,
    number,
    contactId: vendor.id,
    amount,
    date: payDate,
    currencyCode: pfx.currencyCode,
    exchangeRate: pfx.exchangeRate,
    paidThroughAccountId,
    allocations,
    updatedAt: ts,
  } as PaymentMade;
  const refunded = (p.refunds ?? []).reduce((a, r) => a + r.amount, 0);
  if (used + refunded > amount + 0.004) throw bad('The amount is less than what has been applied and refunded');
  if (existing) Object.assign(existing, p);
  else {
    db.paymentsMade.push(p);
    const m = Number(number);
    if (Number.isFinite(m) && m > (db.counters.payment_made || 0)) db.counters.payment_made = m;
  }
  for (const a of allocations) {
    const b = getDoc(a.docId);
    logActivity(db, 'bill', b.id, b.contactId, `Payment of ${money(a.amount)} made`, `Payment #${number} via ${p.mode}`);
  }
  logActivity(db, 'payment_made', p.id, p.contactId, existing ? 'Payment updated' : type === 'vendor_advance' ? 'Supplier advance recorded' : 'Bill payment recorded', `${describeAmount(amount, p)} paid via ${p.mode}`);
  if (pfx.rateChanged) logActivity(db, 'payment_made', p.id, p.contactId, 'Exchange rate changed', `${rateLabel(p.currencyCode!, pfx.rateChanged.from)} changed to ${rateLabel(p.currencyCode!, pfx.rateChanged.to)} (confirmed by the user)`);
  return p;
}

// ================================================================== expenses

export function saveExpense(body: Partial<Expense>, id?: string): Expense {
  const db = getDb();
  const existing = id ? db.expenses.find((e) => e.id === id) : undefined;
  if (id && !existing) throw notFound('Expense');
  // Reference# is stored as invoiceNumber; other modules (and API users) call it referenceNumber
  const ref = (body as { referenceNumber?: unknown }).referenceNumber;
  if (ref !== undefined && body.invoiceNumber === undefined) body.invoiceNumber = str(ref) ?? '';
  delete (body as { referenceNumber?: unknown }).referenceNumber;
  const isMileage = Boolean(body.isMileage ?? existing?.isMileage);
  const itemized = Boolean(body.itemized ?? existing?.itemized) && !isMileage;
  const lines = (body.lines ?? existing?.lines ?? []).filter((l) => l.accountId && n(l.amount) > 0).map((l) => ({ ...l, id: l.id || newId('el'), amount: round2(n(l.amount)), taxId: taxRate(l.taxId) ? l.taxId : undefined }));
  // the amount as the user typed it (tax exclusive expenses keep their pre-tax amount in subTotal)
  let entered = body.amount !== undefined ? round2(numField(body.amount, 'Amount', { empty: 0 })) : existing ? (existing.taxInclusive === false ? existing.subTotal ?? existing.amount : existing.amount) : 0;
  if (isMileage) entered = round2(n(body.distance ?? existing?.distance) * n(body.ratePerKm ?? existing?.ratePerKm));
  if (itemized) for (const l of lines) checkAccount(l.accountId, 'Expense Account', ACCOUNT_RULES.expense);
  const accountId = isMileage ? A.fuel : itemized ? lines[0]?.accountId : body.accountId ?? existing?.accountId;
  if (!accountId) throw bad('Expense Account is required');
  checkAccount(accountId, 'Expense Account', ACCOUNT_RULES.expense);
  if (itemized && !lines.length) throw bad('Add at least one line to the itemized expense');
  if (!itemized && entered <= 0) throw bad('Amount must be greater than zero');
  const paidThroughAccountId = body.paidThroughAccountId ?? existing?.paidThroughAccountId;
  if (!paidThroughAccountId) throw bad('Paid Through is required');
  checkAccount(paidThroughAccountId, 'Paid Through', ACCOUNT_RULES.paidThrough);
  const customerId = body.customerId ?? existing?.customerId;
  const billable = Boolean(customerId) && Boolean(body.billable ?? existing?.billable);
  const vendorId = body.vendorId !== undefined ? body.vendorId || undefined : existing?.vendorId;
  const projectId = body.projectId !== undefined ? body.projectId || undefined : existing?.projectId;
  if (projectId && !db.projects.some((p) => p.id === projectId)) throw bad('Project not found');
  const gst = expenseGst(db, { ...existing, ...body }, vendorId, entered, lines, itemized, isMileage);
  if (gst.vendorGstin && !GSTIN_RE.test(gst.vendorGstin)) throw bad('Enter a valid GSTIN (15 characters, e.g. 33ABCDE1234F1Z5)');
  const ts = now();
  const e: Expense = {
    receipts: [],
    reportingTags: {},
    createdAt: ts,
    ...existing,
    ...body,
    ...gst,
    id: existing?.id ?? newId('exp'),
    date: str(body.date) ?? existing?.date ?? today(),
    accountId,
    itemized,
    lines,
    isMileage,
    paidThroughAccountId,
    vendorId,
    projectId,
    customerId: customerId || undefined,
    billable,
    status: existing?.status === 'invoiced' || existing?.status === 'reimbursed' ? existing.status : body.status === 'reimbursed' ? 'reimbursed' : billable ? 'unbilled' : 'non_billable',
    updatedAt: ts,
  } as Expense;
  if (e.amount <= 0) throw bad('Amount must be greater than zero');
  if (e.receipts.length > 10) throw bad('You can upload a maximum of 10 receipts');
  if (e.reportingTags && typeof e.reportingTags !== 'object') e.reportingTags = {};
  const receiptsOnly = existing && Object.keys(body).every((k) => k === 'receipts');
  if (existing) Object.assign(existing, e);
  else db.expenses.push(e);
  if (receiptsOnly) logActivity(db, 'expense', e.id, e.vendorId, 'Receipts updated', `${e.receipts.length} receipt(s) attached`);
  else logActivity(db, 'expense', e.id, e.vendorId, existing ? 'Expense updated' : `Expense of ${money(e.amount)} recorded`);
  return e;
}

/** Block deleting an expense that has already been billed to a customer. */
export function deleteExpenses(ids: string[]) {
  const db = getDb();
  const blocked = db.expenses.filter((e) => ids.includes(e.id) && e.status === 'invoiced' && e.invoiceId && db.docs.some((d) => d.id === e.invoiceId));
  if (blocked.length) throw bad(blocked.length === 1 ? 'This expense has been invoiced. Delete the invoice first.' : `${blocked.length} of the selected expenses have been invoiced. Delete their invoices first.`);
  const before = db.expenses.length;
  db.expenses = db.expenses.filter((e) => !ids.includes(e.id));
  return { deleted: before - db.expenses.length };
}

export function convertExpenseToInvoice(id: string): TxnDoc {
  const db = getDb();
  const e = db.expenses.find((x) => x.id === id);
  if (!e) throw notFound('Expense');
  if (!e.billable || !e.customerId) throw bad('Only billable expenses with a client can be converted to an invoice');
  if (e.status === 'invoiced') throw bad('This expense has already been invoiced');
  const acct = db.accounts.find((a) => a.id === e.accountId);
  const inv = saveDoc('invoice', {
    contactId: e.customerId,
    date: today(),
    lineItems: [{ id: newId('li'), name: acct?.name ?? 'Expense', description: e.notes, quantity: 1, rate: e.amount, accountId: A.generalIncome, amount: e.amount }],
    discountPercent: 0,
    tdsRate: 0,
    tcsRate: 0,
    adjustment: 0,
  } as Partial<TxnDoc>, 'draft');
  e.status = 'invoiced';
  e.invoiceId = inv.id;
  return inv;
}

export function saveRecurringExpense(body: Partial<RecurringExpense>, id?: string): RecurringExpense {
  const db = getDb();
  const existing = id ? db.recurringExpenses.find((e) => e.id === id) : undefined;
  if (id && !existing) throw notFound('Recurring expense');
  const profileName = str(body.profileName) ?? existing?.profileName;
  if (!profileName) throw bad('Profile Name is required');
  const repeatEvery = body.repeatEvery ?? existing?.repeatEvery;
  if (!repeatEvery?.unit) throw bad('Repeat Every is required');
  const accountId = body.accountId ?? existing?.accountId;
  if (!accountId) throw bad('Expense Account is required');
  checkAccount(accountId, 'Expense Account', ACCOUNT_RULES.expense);
  const entered = body.amount !== undefined ? round2(n(body.amount)) : existing ? (existing.taxInclusive === false ? existing.subTotal ?? existing.amount : existing.amount) : 0;
  if (entered <= 0) throw bad('Amount must be greater than zero');
  const paidThroughAccountId = body.paidThroughAccountId ?? existing?.paidThroughAccountId;
  if (!paidThroughAccountId) throw bad('Paid Through is required');
  checkAccount(paidThroughAccountId, 'Paid Through', ACCOUNT_RULES.paidThrough);
  const vendorId = body.vendorId !== undefined ? body.vendorId || undefined : existing?.vendorId;
  const gst = expenseGst(db, { ...existing, ...body }, vendorId, entered, [], false, false);
  if (gst.vendorGstin && !GSTIN_RE.test(gst.vendorGstin)) throw bad('Enter a valid GSTIN (15 characters, e.g. 33ABCDE1234F1Z5)');
  const amount = gst.amount;
  const ts = now();
  const startOn = str(body.startOn) ?? existing?.startOn ?? today();
  const r: RecurringExpense = {
    reportingTags: {},
    neverExpires: true,
    status: 'active',
    createdAt: ts,
    ...existing,
    ...body,
    ...gst,
    vendorId,
    id: existing?.id ?? newId('rexp'),
    profileName,
    repeatEvery: { n: n(repeatEvery.n, 1), unit: repeatEvery.unit },
    startOn,
    accountId,
    amount,
    paidThroughAccountId,
    billable: Boolean(body.billable ?? existing?.billable) && Boolean(body.customerId ?? existing?.customerId),
    nextDate: existing && existing.startOn === startOn ? existing.nextDate : startOn,
    updatedAt: ts,
  } as RecurringExpense;
  if (r.neverExpires) r.endsOn = undefined;
  if (existing) Object.assign(existing, r);
  else db.recurringExpenses.push(r);
  logActivity(db, 'recurring_expense', r.id, r.vendorId, existing ? 'Profile updated' : 'Recurring expense profile created', `Repeats every ${r.repeatEvery.n} ${r.repeatEvery.unit}(s)`);
  return r;
}

export function recurringExpenseAction(id: string, action: string) {
  const db = getDb();
  const r = db.recurringExpenses.find((x) => x.id === id);
  if (!r) throw notFound('Recurring expense');
  if (action === 'stop') r.status = 'stopped';
  else if (action === 'resume') {
    r.status = 'active';
    if (r.nextDate && r.nextDate < today()) r.nextDate = today();
  } else if (action === 'create_expense') {
    const e = expenseFromProfile(r, today());
    db.expenses.push(e);
    r.lastGeneratedDate = e.date;
    logActivity(db, 'recurring_expense', r.id, r.vendorId, 'Expense created manually from the profile', money(e.amount));
    return { ...r, createdExpenseId: e.id };
  } else throw bad('Unknown action');
  logActivity(db, 'recurring_expense', r.id, r.vendorId, action === 'stop' ? 'Profile stopped' : 'Profile resumed');
  return r;
}

/** the "Record Bulk Payment" for several bills (one payment per vendor). All or nothing. */
export function savePaymentsBulk(list: Partial<PaymentMade>[]) {
  const db = getDb();
  if (!list.length) throw bad('Select at least one bill to pay');
  const before = JSON.stringify({ p: db.paymentsMade, a: db.activities.length, c: db.counters.payment_made });
  try {
    return list.map((x) => savePaymentMade({ ...x, type: 'bill_payment' }));
  } catch (e) {
    const snap = JSON.parse(before) as { p: PaymentMade[]; a: number; c: number };
    db.paymentsMade = snap.p;
    db.activities.length = snap.a;
    db.counters.payment_made = snap.c;
    throw e;
  }
}

/** Applies the unused part of a vendor payment / advance to bills. */
export function applyPaymentMade(id: string, add: { docId: string; amount: number }[]) {
  const db = getDb();
  const p = db.paymentsMade.find((x) => x.id === id);
  if (!p) throw notFound('Payment');
  if (p.status !== 'paid') throw bad('Only paid payments can be applied');
  const total = round2(add.reduce((s2, a) => s2 + n(a.amount), 0));
  if (total > p.unusedAmount + 0.004) throw bad(`Only ${money(p.unusedAmount)} of this payment is unused`);
  for (const a of add) {
    if (!(n(a.amount) > 0)) continue;
    const bill = getDoc(a.docId, 'bill');
    if (bill.contactId !== p.contactId) throw bad('Payments can only be applied to bills of the same supplier');
    assertSameCurrency(p, 'the payment', bill, `bill ${bill.number}`);
    if (n(a.amount) > bill.balance + 0.004) throw bad(`${bill.number}: amount exceeds the balance due (${moneyIn(bill.balance, codeOf(bill))})`);
    const cur = p.allocations.find((x) => x.docId === a.docId);
    if (cur) cur.amount = round2(cur.amount + n(a.amount));
    else p.allocations.push({ docId: a.docId, amount: round2(n(a.amount)) });
    logActivity(db, 'bill', bill.id, bill.contactId, `Payment of ${money(n(a.amount))} applied`, `From payment #${p.number}`);
  }
  // an advance that has been used against bills behaves as a bill payment from here on
  p.type = 'bill_payment';
  return p;
}

/** Records money the vendor paid back out of an excess payment or advance. */
export function refundPaymentMade(id: string, body: Partial<Refund>) {
  const db = getDb();
  const p = db.paymentsMade.find((x) => x.id === id);
  if (!p) throw notFound('Payment');
  if (p.status !== 'paid') throw bad('Only paid payments can be refunded');
  const r = validRefund(body, p.unusedAmount, p);
  p.refunds = [...(p.refunds ?? []), r];
  logActivity(db, 'payment_made', p.id, p.contactId, 'Refund recorded', `${money(r.amount)} refunded via ${r.mode}`);
  return p;
}

export function deletePaymentMadeRefund(id: string, refundId: string) {
  const p = getDb().paymentsMade.find((x) => x.id === id);
  if (!p) throw notFound('Payment');
  p.refunds = (p.refunds ?? []).filter((r) => r.id !== refundId);
  return p;
}

export function generateRecurringNow() {
  return runRecurring(getDb());
}

export { nextRecurrence, computeTotals };
