// One-time move from Zoho Books to Creatign Ledger.
//
//   npx tsx tools/zoho/migrate.mts <folder with the Zoho backup CSVs> <output backup.json>
//
// Reads a Zoho Books "Backup your data" export and rebuilds the books through the app's own API
// on an in-memory database (nothing real is touched), so every document gets the app's own
// totals, statuses and journals. Writes:
//   <output>            a Creatign Ledger backup: restore it in Settings > Data & Backup
//   <output>.report.txt a check of every invoice, payment and expense against Zoho's figures
process.env.DB_FILE = ':memory:';
process.env.UPLOAD_DIR = '/tmp/zoho-migrate-uploads';
process.env.AUTH_DISABLED = '1';
process.env.MAIL_TRANSPORT = 'outbox';
process.env.FX_AUTO_REFRESH = '0';

import fs from 'node:fs';
import path from 'node:path';

const [srcDir, outFile] = process.argv.slice(2);
if (!srcDir || !outFile) {
  console.error('Usage: npx tsx tools/zoho/migrate.mts <zoho-csv-folder> <output.json>');
  process.exit(1);
}

const request = (await import('supertest')).default;
const { parseCsv } = await import('./migrate-csv.mts');
type Row = Record<string, string>;
const appMod = await import('../../server/app.ts');
const { resetDb, getDb } = await import('../../server/db.ts');
resetDb(false);
appMod.boot();
const app = appMod.createApp();

// ------------------------------------------------------------------ helpers


function load(name: string): Row[] {
  const f = path.join(srcDir, name);
  return fs.existsSync(f) ? parseCsv(fs.readFileSync(f, 'utf8')) : [];
}

function group(rows: Row[], key: string) {
  const m = new Map<string, Row[]>();
  for (const r of rows) {
    const k = r[key];
    if (!m.has(k)) m.set(k, []);
    m.get(k)!.push(r);
  }
  return m;
}

const num = (s?: string) => (s && s.trim() !== '' ? Number(s.replace(/^INR\s*/, '').replace(/,/g, '')) : 0);
const r2 = (x: number) => Math.round(x * 100) / 100;
const clean = (s?: string) => (s ?? '').replace(/^'/, '').trim() || undefined;

const problems: string[] = [];
const report: string[] = [];

async function call(method: 'get' | 'post' | 'put', url: string, body?: unknown) {
  const req = request(app)[method](url);
  const r = body !== undefined ? await req.send(body as object) : await req;
  if (r.status >= 400) throw new Error(`${method.toUpperCase()} ${url}: ${r.body?.error || r.text}`);
  return r.body;
}

// ------------------------------------------------------------------ Zoho data

const Z = {
  accounts: load('Chart_of_Accounts.csv'),
  contacts: load('Contacts.csv'),
  contactPersons: load('Contact_Persons.csv'),
  vendors: load('Vendors.csv'),
  items: load('Item.csv'),
  quotes: load('Quote.csv'),
  invoices: load('Invoice.csv'),
  payments: load('Customer_Payment.csv'),
  expenses: load('Expense.csv'),
  journals: load('Journal.csv'),
  creditNotes: load('Credit_Note.csv'),
  bills: load('Bill.csv'),
  vendorPayments: load('Vendor_Payment.csv'),
};
const notHandled = ['Bill.csv', 'Credit_Note.csv', 'Vendor_Payment.csv', 'Vendor_Credits.csv', 'Sales_Order.csv', 'Purchase_Order.csv', 'Recurring_Invoice.csv', 'Recurring_Expense.csv', 'Recurring_Bill.csv', 'Delivery_Challan.csv', 'Sales_Receipt.csv', 'Refund.csv', 'Deposit.csv', 'Transfer_Fund.csv', 'Fixed_Asset.csv', 'Projects.csv', 'Timesheet.csv', 'Budget.csv']
  .filter((f) => load(f).length > 0);
if (notHandled.length) problems.push(`These Zoho files have records this migration does not bring across yet: ${notHandled.join(', ')}`);

const STATE_BY_CODE: Record<string, string> = { TN: 'Tamil Nadu', KA: 'Karnataka', KL: 'Kerala', MH: 'Maharashtra', DL: 'Delhi', AP: 'Andhra Pradesh', TS: 'Telangana', PY: 'Puducherry', GJ: 'Gujarat', WB: 'West Bengal', UP: 'Uttar Pradesh', RJ: 'Rajasthan', HR: 'Haryana', GA: 'Goa' };
const stateOf = (code?: string) => (code ? STATE_BY_CODE[code] ?? code : undefined);
const TREATMENT: Record<string, string> = {
  business_gst: 'registered_business',
  business_registered_composition: 'registered_composition',
  business_none: 'unregistered_business',
  consumer: 'consumer',
  overseas: 'overseas',
  business_sez: 'special_economic_zone',
  deemed_export: 'deemed_export',
};
const taxIdFor = (r: Row) => {
  const t = r['Item Tax'];
  if (t) {
    const m = /^I?GST([\d.]+)$/.exec(t);
    if (m) return `gst${m[1].replace('.', '_')}`;
    problems.push(`Unknown tax "${t}" on ${r['Invoice Number'] || r['Quote Number']}`);
  }
  if (r['Supply Type'] === 'Non-GST Supply') return 'non_gst';
  if (r['Supply Type'] === 'Exempt') return 'exempt';
  return undefined;
};

// ------------------------------------------------------------------ organization

const inv0 = Z.invoices[0] ?? {};
await call('put', '/api/organization', {
  name: inv0['Supplier Org Name'] || 'Creatign Studios',
  email: 'info@creatign.in',
  phone: inv0['Supplier Phone'] || undefined,
  gstin: inv0['Supplier GST Registration Number'] || undefined,
  pan: inv0['Supplier GST Registration Number']?.slice(2, 12) || undefined,
  state: inv0['Supplier State'] || 'Tamil Nadu',
  country: inv0['Supplier Country'] || 'India',
  address: {
    street1: inv0['Supplier Street Address'] || undefined,
    city: inv0['Supplier City'] || undefined,
    state: inv0['Supplier State'] || 'Tamil Nadu',
    pin: inv0['Supplier ZipCode'] || undefined,
    country: inv0['Supplier Country'] || 'India',
  },
  website: 'creatign.in',
});

// ------------------------------------------------------------------ chart of accounts

const ZOHO_TYPE: Record<string, { type: string; subType: string }> = {
  Expense: { type: 'expense', subType: 'expense' },
  'Other Expense': { type: 'expense', subType: 'other_expense' },
  'Cost Of Goods Sold': { type: 'expense', subType: 'cost_of_goods_sold' },
  Income: { type: 'income', subType: 'income' },
  'Other Income': { type: 'income', subType: 'other_income' },
  'Fixed Asset': { type: 'asset', subType: 'fixed_asset' },
  'Other Current Asset': { type: 'asset', subType: 'other_current_asset' },
  'Other Current Liability': { type: 'liability', subType: 'other_current_liability' },
  'Non Current Liability': { type: 'liability', subType: 'long_term_liability' },
  'Other Liability': { type: 'liability', subType: 'other_liability' },
  Equity: { type: 'equity', subType: 'equity' },
  Bank: { type: 'asset', subType: 'bank' },
  Cash: { type: 'asset', subType: 'cash' },
};
let accounts = (await call('get', '/api/accounts')) as { id: string; name: string; type: string; subType: string }[];
const accByName = new Map(accounts.map((a) => [a.name.toLowerCase(), a.id]));

// Zoho's business bank account becomes the app's HDFC account
const bankRow = Z.accounts.find((a) => /^HDFC Bank/.test(a['Account Name'])) ?? Z.accounts.find((a) => a['Account Type'] === 'Bank' && a['Account Status'] === 'Active');
const bankName = bankRow?.['Account Name'] || 'HDFC Bank';
const bankNo = /(\d{8,})/.exec(bankName)?.[1] || '50200085996932';
const hdfc = accounts.find((a) => a.id === 'acc_bank_hdfc') as { code?: string } | undefined;
await call('put', '/api/accounts/acc_bank_hdfc', { name: bankName, code: hdfc?.code, type: 'asset', subType: 'bank', accountNumber: bankNo, bankName: 'HDFC Bank', ifsc: 'HDFC0001052', active: true });
accByName.set(bankName.toLowerCase(), 'acc_bank_hdfc');

// accounts the transactions actually use; the rest of Zoho's default list is left out
const used = new Set<string>();
for (const r of Z.expenses) used.add(r['Expense Account']);
for (const r of Z.invoices) used.add(r['Account']);
for (const r of Z.journals) used.add(r['Account']);
let code = 7000;
async function accountId(name: string): Promise<string> {
  const id = accByName.get(name.toLowerCase());
  if (id) return id;
  const z = Z.accounts.find((a) => a['Account Name'].toLowerCase() === name.toLowerCase());
  const t = ZOHO_TYPE[z?.['Account Type'] ?? 'Expense'] ?? ZOHO_TYPE.Expense;
  const created = await call('post', '/api/accounts', { name, code: String(code++), ...t, description: z?.Description || undefined, active: true });
  accByName.set(name.toLowerCase(), created.id);
  return created.id;
}
for (const name of used) if (name) await accountId(name);

// ------------------------------------------------------------------ contacts

const contactId = new Map<string, string>(); // Zoho contact id -> app id
const contactByName = new Map<string, string>(); // lower display name -> app id (customers)
const persons = group(Z.contactPersons, 'Contact ID');
const takenNames = new Set<string>();
const uniqueName = (n: string) => {
  let name = n.trim();
  let i = 2;
  while (takenNames.has(name.toLowerCase())) name = `${n.trim()} (${i++})`;
  takenNames.add(name.toLowerCase());
  return name;
};
for (const r of Z.contacts) {
  const display = uniqueName(r['Display Name']);
  if (display !== r['Display Name'].trim()) problems.push(`Two Zoho clients are named "${r['Display Name']}"; the second is kept as "${display}"`);
  const pos = stateOf(r['Place Of Contact']);
  const body = {
    kind: 'customer',
    customerType: r['Customer Sub Type'] === 'individual' ? 'individual' : 'business',
    salutation: r.Salutation || undefined,
    firstName: r['First Name'] || undefined,
    lastName: r['Last Name'] || undefined,
    companyName: r['Company Name'] || undefined,
    displayName: display,
    email: r.EmailID || undefined,
    workPhone: clean(r.Phone),
    mobile: clean(r.MobilePhone),
    website: r.Website || undefined,
    gstin: r['GST Identification Number (GSTIN)'] || undefined,
    pan: r['PAN Number'] || undefined,
    gstTreatment: TREATMENT[r['GST Treatment']] || undefined,
    placeOfSupply: pos,
    paymentTerms: 'due_on_receipt',
    billingAddress: { attention: r['Billing Attention'] || undefined, street1: r['Billing Address'] || undefined, street2: r['Billing Street2'] || undefined, city: r['Billing City'] || undefined, state: r['Billing State'] || undefined, pin: r['Billing Code'] || undefined, country: r['Billing Country'] || undefined },
    shippingAddress: { street1: r['Shipping Address'] || undefined, city: r['Shipping City'] || undefined, state: r['Shipping State'] || undefined, pin: r['Shipping Code'] || undefined, country: r['Shipping Country'] || undefined },
    contactPersons: (persons.get(r['Contact ID']) ?? []).map((p) => ({ salutation: p.Salutation || undefined, firstName: p['First Name'] || undefined, lastName: p['Last Name'] || undefined, email: p.EmailID || p['Email ID'] || undefined, workPhone: clean(p.Phone), mobile: clean(p.MobilePhone || p.Mobile) })),
    remarks: r.Notes || undefined,
  };
  let c;
  try {
    c = await call('post', '/api/contacts', body);
  } catch (e) {
    // keep the client even when one detail (say a GSTIN) does not pass the app's checks
    problems.push(`Client "${display}": ${(e as Error).message}; saved without GST details`);
    c = await call('post', '/api/contacts', { ...body, gstin: undefined, gstTreatment: undefined });
  }
  if (r.Status === 'Inactive') await call('post', `/api/contacts/${c.id}/status`, { status: 'inactive' });
  contactId.set(r['Contact ID'], c.id);
  contactByName.set(r['Display Name'].trim().toLowerCase(), c.id);
}
const vendorByName = new Map<string, string>();
for (const r of Z.vendors) {
  const display = uniqueName(r['Display Name'] || r['Contact Name']);
  const c = await call('post', '/api/contacts', {
    kind: 'vendor',
    customerType: 'business',
    companyName: r['Company Name'] || undefined,
    displayName: display,
    email: r.EmailID || undefined,
    workPhone: clean(r.Phone),
    gstin: r['GST Identification Number (GSTIN)'] || undefined,
    paymentTerms: 'due_on_receipt',
    billingAddress: {},
    shippingAddress: {},
  });
  if (r.Status === 'Inactive') await call('post', `/api/contacts/${c.id}/status`, { status: 'inactive' });
  if (r['Contact ID']) contactId.set(r['Contact ID'], c.id);
  vendorByName.set((r['Display Name'] || r['Contact Name']).trim().toLowerCase(), c.id);
}
async function vendorId(name?: string) {
  if (!name?.trim()) return undefined;
  const k = name.trim().toLowerCase();
  if (vendorByName.has(k)) return vendorByName.get(k);
  const c = await call('post', '/api/contacts', { kind: 'vendor', customerType: 'business', displayName: uniqueName(name), paymentTerms: 'due_on_receipt', billingAddress: {}, shippingAddress: {} });
  vendorByName.set(k, c.id);
  return c.id as string;
}

// ------------------------------------------------------------------ items

const itemId = new Map<string, string>(); // Zoho product id -> app id
const itemByName = new Map<string, string>();
for (const r of Z.items) {
  const tax = r['Tax Name'] ? taxIdFor({ 'Item Tax': r['Tax Name'] }) : undefined;
  const body = {
    name: r['Item Name'].trim(),
    type: r['Product Type'] === 'goods' ? 'goods' : 'service',
    unit: r['Usage unit'] || undefined,
    sku: r.SKU || undefined,
    sellable: true,
    sellingPrice: num(r.Rate),
    salesDescription: r.Description || undefined,
    salesAccountId: await accountId(r.Account || 'Sales'),
    purchasable: Boolean(r['Purchase Account']),
    costPrice: num(r['Purchase Rate']),
    purchaseAccountId: await accountId(r['Purchase Account'] || 'Cost of Goods Sold'),
    hsnSac: r['HSN/SAC'] || undefined,
    taxId: tax,
  };
  const same = itemByName.get(body.name.toLowerCase());
  if (same) {
    itemId.set(r['Item ID'], same);
    problems.push(`Zoho has two items named "${body.name}"; both are kept as one item`);
    continue;
  }
  try {
    const it = await call('post', '/api/items', body);
    itemId.set(r['Item ID'], it.id);
    itemByName.set(body.name.toLowerCase(), it.id);
  } catch (e) {
    problems.push(`Item "${body.name}": ${(e as Error).message}`);
  }
}

// ------------------------------------------------------------------ documents (quotes and invoices)

function lineDiscount(r: Row) {
  const gross = (num(r.Quantity) || 1) * num(r['Item Price']);
  const pct = num(r.Discount);
  if (pct) return pct;
  const amt = num(r['Discount Amount']);
  return amt && gross ? (amt / gross) * 100 : undefined;
}

function linesOf(rows: Row[]) {
  return Promise.all(
    rows.map(async (r) => {
      const desc = r['Item Desc']?.trim();
      const name = r['Item Name']?.trim() || desc?.split('\n')[0].slice(0, 120) || 'Service';
      return {
        itemId: (r['Product ID'] && itemId.get(r['Product ID'])) || undefined,
        name,
        description: desc && desc !== name ? desc : undefined,
        quantity: num(r.Quantity) || 1,
        rate: num(r['Item Price']),
        // Zoho exports item discounts as an amount ("Discount Amount") or a percentage ("Discount")
        discountPercent: lineDiscount(r),
        taxId: taxIdFor(r) ?? '',
        hsnSac: r['HSN/SAC'] || undefined,
        accountId: r.Account ? await accountId(r.Account) : undefined,
      };
    }),
  );
}

function docBody(h: Row, kind: 'quote' | 'invoice') {
  const tdsEntity = h['TDS Calculation Type'] === 'entity_level' ? num(h['TDS Percentage']) : 0;
  const treatment = TREATMENT[h['GST Treatment']];
  return {
    kind,
    contactId: contactId.get(h['Customer ID']),
    number: (kind === 'invoice' ? h['Invoice Number'] : h['Quote Number']).trim(),
    date: kind === 'invoice' ? h['Invoice Date'] : h['Quote Date'],
    dueDate: kind === 'invoice' ? h['Due Date'] || undefined : undefined,
    expiryDate: kind === 'quote' ? h['Expiry Date'] || undefined : undefined,
    orderNumber: h.PurchaseOrder || undefined,
    subject: h.Subject?.trim() || undefined,
    customerNotes: h.Notes?.trim() || undefined,
    terms: h['Terms & Conditions']?.trim() || undefined,
    discountPercent: num(h['Entity Discount Percent']),
    tdsRate: tdsEntity,
    tcsRate: 0,
    adjustment: num(h.Adjustment),
    adjustmentLabel: h['Adjustment Description'] || undefined,
    gstTreatment: treatment,
    gstin: h['GST Identification Number (GSTIN)'] || undefined,
    destinationOfSupply: stateOf(h['Place of Supply']) || (treatment === 'overseas' ? undefined : undefined),
    billingAddress: h['Billing Address'] || h['Billing City'] ? { attention: h['Billing Attention'] || undefined, street1: h['Billing Address'] || undefined, city: h['Billing City'] || undefined, state: h['Billing State'] || undefined, pin: h['Billing Code'] || undefined, country: h['Billing Country'] || undefined } : undefined,
    shippingAddress: h['Shipping Address'] ? { street1: h['Shipping Address'] || undefined, city: h['Shipping City'] || undefined, state: h['Shipping State'] || undefined, pin: h['Shipping Code'] || undefined, country: h['Shipping Country'] || undefined } : undefined,
  };
}

type Doc = { id: string; number: string; total: number; balance: number; status: string; contactId: string };
const check = (what: string, ours: number, theirs: number) => {
  if (Math.abs(ours - theirs) > 0.011) problems.push(`${what}: Creatign ${ours.toFixed(2)}, Zoho ${theirs.toFixed(2)}`);
};

/** Zoho rounds tax and percentage discounts per line slightly differently. A difference under ₹1
 * is booked as a rounding adjustment, so every document keeps Zoho's exact total. */
async function matchZohoTotal(d: Doc, body: { adjustment: number; adjustmentLabel?: string }, zohoTotal: number, label: string): Promise<Doc> {
  const diff = r2(zohoTotal - d.total);
  if (Math.abs(diff) < 0.005 || Math.abs(diff) >= 1) return d;
  roundings.push(`${label}: ${diff > 0 ? '+' : ''}${diff.toFixed(2)}`);
  return call('put', `/api/docs/${d.id}`, { adjustment: r2(body.adjustment + diff), adjustmentLabel: body.adjustment ? body.adjustmentLabel : 'Rounding' });
}
const roundings: string[] = [];

// quotes first, so invoices can link back to them
const quoteIdByNumber = new Map<string, string>();
const QUOTE_ACTION: Record<string, string | undefined> = { accepted: 'accept', rejected: 'decline', declined: 'decline' };
for (const [, rows] of group(Z.quotes, 'Quote ID')) {
  const h = rows[0];
  const body = { ...docBody(h, 'quote'), lineItems: await linesOf(rows) };
  try {
    const status = h['Quote Status'];
    let d: Doc = await call('post', '/api/docs', { ...body, mode: status === 'draft' ? 'draft' : 'send' });
    d = await matchZohoTotal(d, body, num(h.Total), `Quote ${d.number}`);
    if (QUOTE_ACTION[status]) await call('post', `/api/docs/${d.id}/actions/${QUOTE_ACTION[status]}`, {});
    check(`Quote ${d.number} total`, d.total, num(h.Total));
    quoteIdByNumber.set(d.number, d.id);
  } catch (e) {
    problems.push(`Quote ${body.number}: ${(e as Error).message}`);
  }
}

const invoiceByKey = new Map<string, Doc>(); // contact + number -> doc
const zohoInvoice = new Map<string, Row>();
let invoices = 0;
const invGroups = [...group(Z.invoices, 'Invoice ID')].sort((a, b) => a[1][0]['Invoice Date'].localeCompare(b[1][0]['Invoice Date']));
for (const [, rows] of invGroups) {
  const h = rows[0];
  const status = h['Invoice Status'];
  const body = { ...docBody(h, 'invoice'), lineItems: await linesOf(rows), quoteId: h['Estimate Number'] ? quoteIdByNumber.get(h['Estimate Number'].trim()) : undefined };
  try {
    let d: Doc = await call('post', '/api/docs', { ...body, mode: status === 'Draft' ? 'draft' : 'send' });
    d = await matchZohoTotal(d, body, num(h.Total), `Invoice ${d.number}`);
    if (status === 'Void') d = await call('post', `/api/docs/${d.id}/actions/void`, {});
    check(`Invoice ${d.number} total`, d.total, num(h.Total));
    invoiceByKey.set(`${d.contactId}|${d.number}`, d);
    zohoInvoice.set(`${d.contactId}|${d.number}`, h);
    invoices++;
  } catch (e) {
    problems.push(`Invoice ${body.number} (${h['Customer Name']}): ${(e as Error).message}`);
  }
}

// ------------------------------------------------------------------ payments received

const MODE: Record<string, string> = { 'Bank Transfer': 'Bank Transfer', 'Bank Remittance': 'Bank Remittance', Cash: 'Cash', Cheque: 'Cheque', UPI: 'UPI' };
let payments = 0;
const payGroups = [...group(Z.payments, 'CustomerPayment ID')].sort((a, b) => a[1][0].Date.localeCompare(b[1][0].Date) || a[1][0]['Created Time'].localeCompare(b[1][0]['Created Time']));
for (const [, rows] of payGroups) {
  const h = rows[0];
  const cid = contactId.get(h.CustomerID);
  const tds = r2(rows.reduce((s, r) => s + num(r['Withholding Tax Amount']), 0));
  const allocations: { docId: string; amount: number }[] = [];
  for (const r of rows) {
    if (!r['Invoice Number']) continue;
    const inv = invoiceByKey.get(`${cid}|${r['Invoice Number'].trim()}`);
    if (!inv) {
      problems.push(`Payment #${h['Payment Number']}: invoice ${r['Invoice Number']} was not found`);
      continue;
    }
    allocations.push({ docId: inv.id, amount: r2(num(r['Amount Applied to Invoice']) + num(r['Withholding Tax Amount'])) });
  }
  try {
    await call('post', '/api/payments-received', {
      contactId: cid,
      number: h['Payment Number'] || undefined,
      amount: num(h.Amount),
      bankCharges: num(h['Bank Charges']),
      date: h.Date,
      mode: MODE[h.Mode] ?? h.Mode ?? 'Bank Transfer',
      depositToAccountId: (h['Deposit To'] && accByName.get(h['Deposit To'].toLowerCase())) || 'acc_bank_hdfc',
      referenceNumber: h['Reference Number'] || undefined,
      notes: h.Description || undefined,
      tdsDeducted: tds > 0,
      tdsAmount: tds,
      allocations,
    });
    payments++;
  } catch (e) {
    problems.push(`Payment #${h['Payment Number']} (${h['Customer Name']}, ${h.Date}): ${(e as Error).message}`);
  }
}

// ------------------------------------------------------------------ write-offs
// Zoho closed some invoices with less money than their total (a write-off, or TDS the client
// kept without a TDS entry). The backup has no write-off records, so the gap is written off here
// on the last payment date, as Zoho does (Bad Debt).
const writeOffs: string[] = [];
{
  const open = (await call('get', '/api/docs?kind=invoice&status=all')) as Doc[];
  for (const d of open) {
    const z = zohoInvoice.get(`${d.contactId}|${d.number}`);
    if (!z || z['Invoice Status'] !== 'Closed' || d.balance < 0.005) continue;
    const date = z['Last Payment Date'] || z['Invoice Date'];
    await call('post', `/api/docs/${d.id}/actions/write_off`, { date, reason: 'Closed in Zoho Books with this amount unpaid' });
    writeOffs.push(`${d.number} (${z['Customer Name']}): ${d.balance.toFixed(2)} of ${d.total.toFixed(2)} on ${date}`);
  }
}

// ------------------------------------------------------------------ expenses

let expenses = 0;
const expSorted = [...Z.expenses].sort((a, b) => a['Expense Date'].localeCompare(b['Expense Date']));
for (const r of expSorted) {
  const cust = r['Customer Name'] ? contactByName.get(r['Customer Name'].trim().toLowerCase()) : undefined;
  try {
    await call('post', '/api/expenses', {
      date: r['Expense Date'],
      accountId: await accountId(r['Expense Account']),
      amount: num(r['Expense Amount']) || num(r.Total),
      paidThroughAccountId: accByName.get(r['Paid Through'].toLowerCase()) || 'acc_bank_hdfc',
      vendorId: await vendorId(r.Vendor),
      notes: r['Expense Description']?.trim() || undefined,
      referenceNumber: r['Reference#'] || undefined,
      customerId: cust,
      billable: r['Is Billable'] === 'true' && Boolean(cust),
      taxInclusive: r['Is Inclusive Tax'] === 'true',
    });
    expenses++;
  } catch (e) {
    problems.push(`Expense ${r['Expense Date']} ${r['Expense Account']} ${r.Total}: ${(e as Error).message}`);
  }
}

// ------------------------------------------------------------------ manual journals

let journals = 0;
for (const [, rows] of group(Z.journals, 'Journal ID')) {
  const h = rows[0];
  try {
    await call('post', '/api/manual-journals', {
      date: h['Journal Date'],
      reference: h['Reference Number'] || undefined,
      notes: h.Notes || undefined,
      status: 'published',
      lines: await Promise.all(rows.map(async (r) => ({ accountId: await accountId(r.Account), debit: num(r.Debit), credit: num(r.Credit), description: r.Description || undefined }))),
    });
    journals++;
  } catch (e) {
    problems.push(`Journal ${h['Journal Number']} (${h['Journal Date']}): ${(e as Error).message}`);
  }
}

// ------------------------------------------------------------------ check against Zoho

const docs = (await call('get', '/api/docs?kind=invoice&status=all')) as Doc[];
const zohoStatus: Record<string, string[]> = { Closed: ['paid'], Overdue: ['overdue', 'open', 'partially_paid'], Open: ['open', 'overdue', 'partially_paid'], PartiallyPaid: ['partially_paid', 'overdue'], Draft: ['draft'], Void: ['void'] };
let zohoBalance = 0;
let ourBalance = 0;
for (const d of docs) {
  const z = zohoInvoice.get(`${d.contactId}|${d.number}`);
  if (!z) continue;
  if (!['Draft', 'Void'].includes(z['Invoice Status'])) {
    zohoBalance += num(z.Balance);
    ourBalance += d.balance;
    check(`Invoice ${d.number} balance due`, d.balance, num(z.Balance));
  }
  if (!(zohoStatus[z['Invoice Status']] ?? []).includes(d.status)) problems.push(`Invoice ${d.number}: status ${d.status} in Creatign, ${z['Invoice Status']} in Zoho`);
}
const db = getDb();
const zohoReceived = [...group(Z.payments, 'CustomerPayment ID').values()].reduce((s, rows) => s + num(rows[0].Amount), 0);
const ourReceived = db.paymentsReceived.filter((p) => p.status !== 'void').reduce((s, p) => s + p.amount, 0);
const zohoUnused = [...group(Z.payments, 'CustomerPayment ID').values()].reduce((s, rows) => s + num(rows[0]['Unused Amount']), 0);
const ourUnused = db.paymentsReceived.filter((p) => p.status !== 'void').reduce((s, p) => s + (p.unusedAmount || 0), 0);
const zohoSpent = Z.expenses.reduce((s, r) => s + num(r.Total), 0);
const ourSpent = db.expenses.reduce((s, e) => s + (e.total ?? e.amount), 0);

const tb = await call('get', '/api/reports/trial-balance?to=2999-12-31');
const fy = (y: number) => ({ from: `${y}-04-01`, to: `${y + 1}-03-31` });
const lines = (label: string, a: number, b: number) => `${label.padEnd(34)} ${a.toLocaleString('en-IN', { minimumFractionDigits: 2 }).padStart(16)} ${b.toLocaleString('en-IN', { minimumFractionDigits: 2 }).padStart(16)}  ${Math.abs(a - b) < 0.011 ? 'OK' : 'DIFFERENT'}`;

report.push('Zoho Books -> Creatign Ledger migration check', `Generated ${new Date().toISOString()}`, '');
report.push(`${'What'.padEnd(34)} ${'Creatign'.padStart(16)} ${'Zoho'.padStart(16)}`);
report.push(lines('Clients', db.contacts.filter((c) => c.kind === 'customer').length, Z.contacts.length));
report.push(lines('Items (duplicate names merged)', db.items.length, new Set(Z.items.map((r) => r['Item Name'].trim().toLowerCase())).size));
report.push(lines('Quotes', db.docs.filter((d) => d.kind === 'quote').length, group(Z.quotes, 'Quote ID').size));
report.push(lines('Invoices', invoices, group(Z.invoices, 'Invoice ID').size));
report.push(lines('Payments received', payments, group(Z.payments, 'CustomerPayment ID').size));
report.push(lines('Expenses', expenses, Z.expenses.length));
report.push(lines('Manual journals', journals, group(Z.journals, 'Journal ID').size));
report.push(lines('Money received (total)', r2(ourReceived), r2(zohoReceived)));
report.push(lines('Unused client credits', r2(ourUnused), r2(zohoUnused)));
report.push(lines('Still to collect (invoice balances)', r2(ourBalance), r2(zohoBalance)));
report.push(lines('Expenses (total)', r2(ourSpent), r2(zohoSpent)));
report.push('', `Trial balance: debits ${Number(tb.totalDebit).toFixed(2)}, credits ${Number(tb.totalCredit).toFixed(2)}`);
const sum = (xs: { amount: number }[] = []) => xs.reduce((a, x) => a + x.amount, 0);
report.push('', 'Profit and Loss by financial year (compare with Zoho > Reports > Profit and Loss):');
for (const y of [2023, 2024, 2025, 2026]) {
  const p = await call('get', `/api/reports/profit-and-loss?from=${fy(y).from}&to=${fy(y).to}`);
  const income = sum(p.operatingIncome) + sum(p.otherIncome);
  const spend = sum(p.cogs) + sum(p.operatingExpense) + sum(p.otherExpense);
  report.push(`  FY ${y}-${String(y + 1).slice(2)}: income ${income.toLocaleString('en-IN', { minimumFractionDigits: 2 })}, expenses ${spend.toLocaleString('en-IN', { minimumFractionDigits: 2 })}, net profit ${Number(p.netProfit).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`);
}
if (writeOffs.length) report.push('', `Written off, as in Zoho (${writeOffs.length}). Some look like 1% TDS the client kept; your accountant may prefer TDS Receivable for those:`, ...writeOffs.map((x) => `- ${x}`));
if (roundings.length) report.push('', `Rounding adjustments (under ₹1, so totals match Zoho exactly): ${roundings.length}`, ...roundings.map((x) => `- ${x}`));
report.push('', problems.length ? `Items to look at (${problems.length}):` : 'Every invoice total, balance and status matches Zoho.', ...problems.map((p) => `- ${p}`));

// ------------------------------------------------------------------ write the backup

const backup = await call('get', '/api/admin/backup');
// the restore keeps the live site's own team and sign-ins; drop this script's placeholder user and
// the "added today" timeline entries it created, so the history reads as imported, not re-typed
backup.users = [];
backup.activities = [];
for (const d of backup.docs) delete d.createdById;
fs.writeFileSync(outFile, JSON.stringify(backup));
fs.writeFileSync(`${outFile}.report.txt`, report.join('\n') + '\n');
console.log(report.join('\n'));
process.exit(0);
