import { useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Pencil, Mail, Share2, FileText, Printer, ChevronDown, ChevronLeft, MoreHorizontal, X, Lock, Unlock, Copy, Trash2, Ban, BookOpen, Repeat, Bell, CreditCard, Truck, ArrowRightLeft, CheckCircle2, RotateCcw, Paperclip, MessageSquare, Send, ThumbsUp, ThumbsDown, Sparkles } from 'lucide-react';
import { isUnposted, needsApproval } from '@shared/approval';
import { DOC_META } from '@shared/docmeta';
import { fmtDate, fmtDateTime, frequencyLabel, today } from '@shared/format';
import { moneyIn, rateLabel } from '@shared/currency';
import { CurrencyFacts, PaymentRateField, usePaymentRate } from '../../components/currency';
import { PAYMENT_MODES, PAYMENT_TERMS, type Contact, type DocKind, type Journal, type TxnDoc } from '@shared/types';
import { api, qs, useAction, useApi } from '../../api';
import { useBoot } from '../../lib/app';
import { AccountSelect, DateInput, Dropdown, Field, KV, MenuItem, Modal, MoneyInput, Pill, Select, Spinner, Status, Tabs, clsx, useConfirm } from '../../components/ui';
import { EmailModal, JournalTable, MailLog, ShareModal, Timeline, Comments } from '../../components/shared';
import { CustomerActivity, InvoiceNotices } from '../../components/portal/PaymentNotices';
import { AddressBlock, DocumentPreview } from '../../components/DocumentPreview';
import { CustomizeMenu, useDocTemplate } from '../../components/pdf/Customize';
import { TaxRows } from '../../components/gst';
import { isIntraState, taxLabel, treatmentLabel } from '@shared/gst';
import { printPage } from '../../lib/print';
import { toast } from '../../lib/toast';

type Related = {
  quote?: TxnDoc;
  salesOrder?: TxnDoc;
  deliveryChallan?: TxnDoc;
  purchaseOrder?: TxnDoc;
  invoice?: TxnDoc;
  profile?: TxnDoc;
  children: TxnDoc[];
  payments: { id: string; number: string; date: string; mode: string; status: string; amount: number }[];
  creditsApplied: { id: string; creditId: string; creditNumber: string; amount: number; date: string }[];
  appliedTo: { id: string; invoiceId: string; number?: string; amount: number; date: string }[];
};
export type DocDetailData = TxnDoc & { contactName: string; contact?: Contact; related: Related; journals: Journal[] };

const pdfLabel = (k: DocKind) => `${DOC_META[k].label.replace('Recurring ', '')} PDF`;

function DocPdf({ d, preferences }: { d: DocDetailData; preferences: Record<string, unknown> }) {
  const { organization: org } = useBoot();
  const template = useDocTemplate(d.kind, d.templateId);
  return <DocumentPreview doc={d} org={org} contact={d.contact} template={template} preferences={preferences} />;
}

/** Plain (non-PDF) view of a transaction, like the details view with "Show PDF View" off. */
function DocSummary({ d }: { d: DocDetailData }) {
  const meta = DOC_META[d.kind];
  return (
    <div className="rounded-md border border-slate-200 bg-white">
      <div className="grid grid-cols-1 gap-x-10 gap-y-1 p-3 sm:grid-cols-2 sm:p-5">
        <KV k={meta.numberLabel} v={d.number || d.profileName} />
        <KV k={meta.dateLabel} v={fmtDate(d.date)} />
        <KV k={meta.side === 'sales' ? 'Client' : 'Supplier'} v={d.contactName} />
        {d.dueDate && <KV k="Due Date" v={fmtDate(d.dueDate)} />}
        {d.referenceNumber && <KV k="Reference#" v={d.referenceNumber} />}
        {d.salesperson && <KV k="Salesperson" v={d.salesperson} />}
        {d.gstTreatment && <KV k="GST Treatment" v={treatmentLabel(d.gstTreatment)} />}
        {d.gstin && <KV k="GSTIN" v={d.gstin} />}
        {d.sourceOfSupply && <KV k="Source of Supply" v={d.sourceOfSupply} />}
        {d.destinationOfSupply && <KV k="Destination of Supply" v={d.destinationOfSupply} />}
        {d.reverseCharge && <KV k="Reverse Charge" v="Yes" />}
      </div>
      {/* phones: one row per line, quantity × rate under the name */}
      <div className="divide-y divide-slate-100 border-t border-slate-200 md:hidden">
        {d.lineItems.map((l) => (
          <div key={l.id} className="flex justify-between gap-3 px-3 py-2.5">
            <div className="min-w-0">
              <div className="font-medium">{l.name}</div>
              {l.description && <div className="text-xs text-slate-500">{l.description}</div>}
              <div className="mt-0.5 text-xs text-slate-500">
                {l.quantity} {l.unit} × {moneyIn(l.rate, d.currencyCode)}
                {l.taxId ? ` · ${taxLabel(l.taxId, isIntraState(d.sourceOfSupply, d.destinationOfSupply, d.gstTreatment))}` : ''}
              </div>
            </div>
            <div className="shrink-0 text-right tabular-nums">{moneyIn(l.amount, d.currencyCode)}</div>
          </div>
        ))}
      </div>
      <table className="table border-t border-slate-200 max-md:!hidden">
        <thead>
          <tr>
            <th>Item & Description</th>
            <th className="text-right">Qty</th>
            <th className="text-right">Rate</th>
            {d.lineItems.some((l) => l.taxId) && <th className="text-right">Tax</th>}
            <th className="text-right">Amount</th>
          </tr>
        </thead>
        <tbody>
          {d.lineItems.map((l) => (
            <tr key={l.id}>
              <td>
                <div className="font-medium">{l.name}</div>
                {l.description && <div className="text-xs text-slate-500">{l.description}</div>}
              </td>
              <td className="text-right">{l.quantity} {l.unit}</td>
              <td className="text-right">{moneyIn(l.rate, d.currencyCode)}</td>
              {d.lineItems.some((x) => x.taxId) && <td className="text-right text-xs">{taxLabel(l.taxId, isIntraState(d.sourceOfSupply, d.destinationOfSupply, d.gstTreatment))}{l.taxAmount ? <div className="text-slate-500">{moneyIn(l.taxAmount, d.currencyCode)}</div> : null}</td>}
              <td className="text-right">{moneyIn(l.amount, d.currencyCode)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="ml-auto w-full p-3 sm:w-80 sm:p-5">
        <div className="flex justify-between py-1 text-[13px]"><span>Sub Total</span><span>{moneyIn(d.subTotal, d.currencyCode)}</span></div>
        <TaxRows rows={d.taxBreakdown} reverseCharge={d.reverseCharge} inclusive={d.taxInclusive} />
        <div className="mt-1 flex justify-between border-t border-slate-200 pt-2 text-[14px] font-semibold"><span>Total</span><span>{moneyIn(d.total, d.currencyCode)}</span></div>
      </div>
    </div>
  );
}

export function DocDetail({ kind }: { kind: DocKind }) {
  const { id } = useParams();
  const [search, setSearch] = useSearchParams();
  const navigate = useNavigate();
  const { organization: org, accounts, approvals: approvalPrefs, preferences } = useBoot();
  const meta = DOC_META[kind];
  const { data: d, isLoading, error } = useApi<DocDetailData>(`/docs/${id}`);
  const [tab, setTab] = useState<string>('document');
  const [pdfView, setPdfView] = useState(() => typeof window === 'undefined' || window.innerWidth >= 768);
  const [emailOpen, setEmailOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [modal, setModal] = useState<null | 'refund' | 'apply' | 'writeoff' | 'expected' | 'cancelItems' | 'reject'>(null);
  const confirm = useConfirm();
  const act = useAction(
    (a: { action: string; body?: unknown }) => api<TxnDoc>(`/docs/${id}/actions/${a.action}`, { body: a.body || {} }),
    (r) => ({ pending_approval: `${meta.label} submitted for approval`, approved: `${meta.label} approved`, rejected: `${meta.label} rejected` })[r.status] ?? 'Done',
  );
  const del = useAction(() => api(`/docs/${id}`, { method: 'DELETE' }), `${meta.label} deleted`);

  useEffect(() => {
    setTab(meta.recurring ? 'overview' : 'document');
  }, [id, meta.recurring]);
  useEffect(() => {
    if (search.get('send') === '1' && d) {
      setEmailOpen(true);
      search.delete('send');
      setSearch(search, { replace: true });
    }
  }, [search, d, setSearch]);

  if (isLoading) return <Spinner />;
  if (error || !d) return <div className="p-8 text-red-600">{(error as Error)?.message || 'Not found'}</div>;

  const run = (action: string, body?: unknown) => act.mutate({ action, body });
  const sales = meta.side === 'sales';
  const posted = d.status !== 'void' && !isUnposted(d.status);
  // approval workflow: with approvals on, a draft must be approved before it is sent/confirmed/opened
  const approvals = !meta.recurring && !!approvalPrefs?.[kind];
  const awaiting = approvals && needsApproval(d.status);
  const canPost = !awaiting && (d.status === 'draft' || d.status === 'approved');
  const unpaid = ['open', 'sent', 'overdue', 'due_today', 'partially_paid'].includes(d.status);
  const convert = (to: DocKind) => navigate(`${DOC_META[to].path}/new?from=${d.id}`);
  const lockItem = (
    <MenuItem icon={d.locked ? <Unlock size={13} /> : <Lock size={13} />} onClick={() => run(d.locked ? 'unlock' : 'lock')}>
      {d.locked ? `Unlock ${meta.label}` : `Lock ${meta.label}`}
    </MenuItem>
  );
  const cloneItem = (
    <MenuItem icon={<Copy size={13} />} onClick={() => convert(kind)}>
      Clone
    </MenuItem>
  );
  const deleteItem = (
    <MenuItem
      danger
      icon={<Trash2 size={13} />}
      onClick={() =>
        confirm.ask(`Delete ${meta.label}`, `${meta.label} ${d.number || d.profileName} will be deleted permanently. This cannot be undone.`, () => del.mutate(undefined, { onSuccess: () => navigate(meta.path) }), { danger: true, label: 'Delete' })
      }
    >
      Delete
    </MenuItem>
  );
  const voidItem = (
    <MenuItem icon={<Ban size={13} />} onClick={() => confirm.ask(`Void ${meta.label}`, `Voiding ${d.number} removes it from your books. The document stays for reference.`, () => run('void'), { danger: true, label: 'Void' })}>
      Void
    </MenuItem>
  );
  const journalItem = meta.posts ? (
    <MenuItem icon={<BookOpen size={13} />} onClick={() => setTab('journal')}>
      View Journal
    </MenuItem>
  ) : null;
  const prefsItem = (
    <MenuItem icon={<FileText size={13} />} onClick={() => navigate('/settings/preferences')}>
      {meta.label} Preferences
    </MenuItem>
  );

  // ------------------------------------------------------------ toolbar (per document type)
  const primary: ReactNode[] = [];
  let more: ReactNode = null;
  switch (kind) {
    case 'quote':
      if (canPost || d.status === 'sent')
        primary.push(
          <Dropdown key="mark" button={() => <ToolbarBtn icon={<CheckCircle2 size={14} />}>Mark as <ChevronDown size={12} /></ToolbarBtn>}>
            {canPost && <MenuItem onClick={() => run('mark_sent')}>Mark as Sent</MenuItem>}
            <MenuItem onClick={() => run('accept')}>Mark as Accepted</MenuItem>
            <MenuItem onClick={() => run('decline')}>Mark as Declined</MenuItem>
          </Dropdown>,
        );
      if (!awaiting && d.status !== 'invoiced' && d.status !== 'declined') primary.push(<ToolbarBtn key="inv" icon={<ArrowRightLeft size={14} />} onClick={() => convert('invoice')}>Convert to Invoice</ToolbarBtn>);
      more = (
        <>
          {!awaiting && d.status !== 'invoiced' && <MenuItem onClick={() => convert('sales_order')}>Convert to Sales Order</MenuItem>}
          {cloneItem}
          {deleteItem}
          {lockItem}
          {prefsItem}
        </>
      );
      break;
    case 'sales_order':
      if (canPost) primary.push(<ToolbarBtn key="conf" icon={<CheckCircle2 size={14} />} onClick={() => run('confirm')}>Mark as Confirmed</ToolbarBtn>);
      if (!awaiting && d.status !== 'void' && d.invoiceStatus !== 'invoiced') primary.push(<ToolbarBtn key="inv" icon={<ArrowRightLeft size={14} />} onClick={() => convert('invoice')}>Convert to Invoice</ToolbarBtn>);
      more = (
        <>
          {!awaiting && <MenuItem onClick={() => convert('purchase_order')}>Convert to Purchase Order</MenuItem>}
          {d.shipmentStatus === 'fulfilled' ? <MenuItem icon={<RotateCcw size={13} />} onClick={() => run('undo_fulfillment')}>Undo Fulfillment</MenuItem> : <MenuItem icon={<Truck size={13} />} onClick={() => run('fulfill')}>Mark as Fulfilled</MenuItem>}
          <MenuItem onClick={() => setModal('cancelItems')}>Cancel Items</MenuItem>
          {d.status !== 'void' && voidItem}
          {cloneItem}
          {deleteItem}
          {lockItem}
        </>
      );
      break;
    case 'invoice':
      if (canPost) primary.push(<ToolbarBtn key="sent" icon={<CheckCircle2 size={14} />} onClick={() => run('mark_sent')}>Mark as Sent</ToolbarBtn>);
      if (unpaid)
        primary.push(
          <Dropdown key="rem" button={() => <ToolbarBtn icon={<Bell size={14} />}>Reminders <ChevronDown size={12} /></ToolbarBtn>}>
            <MenuItem onClick={() => setEmailOpen(true)}>Send Email</MenuItem>
            <MenuItem onClick={() => run(d.remindersStopped ? 'enable_reminders' : 'stop_reminders')}>{d.remindersStopped ? 'Enable Reminders' : 'Stop Reminders'}</MenuItem>
            <MenuItem onClick={() => setModal('expected')}>Expected Payment Date</MenuItem>
          </Dropdown>,
          <Dropdown key="pay" button={() => <ToolbarBtn icon={<CreditCard size={14} />}>Record Payment <ChevronDown size={12} /></ToolbarBtn>}>
            <MenuItem onClick={() => navigate(`/sales/payments-received/new?invoiceId=${d.id}&contactId=${d.contactId}`)}>Record Payment</MenuItem>
            <MenuItem onClick={() => setModal('writeoff')}>Write Off</MenuItem>
          </Dropdown>,
        );
      if (d.writeOff) primary.push(<ToolbarBtn key="cwo" onClick={() => run('cancel_write_off')}>Cancel Write Off</ToolbarBtn>);
      more = (
        <>
          <MenuItem icon={<Repeat size={13} />} onClick={() => convert('recurring_invoice')}>Make Recurring</MenuItem>
          {posted && <MenuItem onClick={() => convert('credit_note')}>Create Credit Note</MenuItem>}
          {posted && <MenuItem onClick={() => navigate(`/sales/invoices/new?from=${d.id}`)}>Create Debit Note</MenuItem>}
          {cloneItem}
          {d.status !== 'void' && voidItem}
          {journalItem}
          {deleteItem}
          {lockItem}
          {prefsItem}
        </>
      );
      break;
    case 'retainer_invoice':
      if (d.status === 'draft') primary.push(<ToolbarBtn key="sent" icon={<CheckCircle2 size={14} />} onClick={() => run('mark_sent')}>Mark as Sent</ToolbarBtn>);
      if (d.status === 'sent' || d.status === 'partially_paid') primary.push(<ToolbarBtn key="pay" icon={<CreditCard size={14} />} onClick={() => navigate(`/sales/payments-received/new?retainerInvoiceId=${d.id}&contactId=${d.contactId}`)}>Record Advance</ToolbarBtn>);
      more = (
        <>
          {d.status !== 'draft' && d.status !== 'void' && !(d.amountPaid ?? 0) && <MenuItem onClick={() => run('revert_to_draft')}>Revert to Draft</MenuItem>}
          {cloneItem}
          {d.status !== 'void' && voidItem}
          {deleteItem}
          {lockItem}
        </>
      );
      break;
    case 'delivery_challan':
      if (d.status === 'draft') primary.push(<ToolbarBtn key="open" onClick={() => run('convert_to_open')}>Convert to Open</ToolbarBtn>);
      if (d.status === 'open') primary.push(<ToolbarBtn key="del" icon={<Truck size={14} />} onClick={() => run('mark_delivered')}>Mark as Delivered</ToolbarBtn>);
      if (d.status !== 'void' && d.invoiceStatus !== 'invoiced') primary.push(<ToolbarBtn key="inv" icon={<ArrowRightLeft size={14} />} onClick={() => convert('invoice')}>Convert to Invoice</ToolbarBtn>);
      more = (
        <>
          {d.status === 'delivered' && <MenuItem onClick={() => run('revert_to_open')}>Revert to Open</MenuItem>}
          {cloneItem}
          {d.status !== 'void' && voidItem}
          {deleteItem}
          {lockItem}
        </>
      );
      break;
    case 'credit_note':
    case 'vendor_credit':
      if (canPost) primary.push(<ToolbarBtn key="open" onClick={() => run('convert_to_open')}>Convert to Open</ToolbarBtn>);
      if (d.status === 'open') primary.push(<ToolbarBtn key="apply" onClick={() => setModal('apply')}>Apply to {sales ? 'Invoices' : 'Bills'}</ToolbarBtn>, <ToolbarBtn key="refund" onClick={() => setModal('refund')}>Refund</ToolbarBtn>);
      more = (
        <>
          {cloneItem}
          {d.status !== 'void' && voidItem}
          {journalItem}
          {deleteItem}
          {lockItem}
        </>
      );
      break;
    case 'purchase_order':
      if (canPost) primary.push(<ToolbarBtn key="issue" onClick={() => run('mark_sent')}>Mark as Issued</ToolbarBtn>);
      if (!awaiting && d.status !== 'cancelled' && !d.received) primary.push(<ToolbarBtn key="recv" icon={<Truck size={14} />} onClick={() => run('mark_received')}>Receive Goods</ToolbarBtn>);
      if (!awaiting && d.status !== 'cancelled' && d.billedStatus !== 'billed') primary.push(<ToolbarBtn key="bill" icon={<ArrowRightLeft size={14} />} onClick={() => convert('bill')}>Convert to Bill</ToolbarBtn>);
      more = (
        <>
          {cloneItem}
          {d.status === 'cancelled' ? <MenuItem onClick={() => run('reopen')}>Reopen</MenuItem> : <MenuItem icon={<Ban size={13} />} onClick={() => run('cancel')}>Mark as Cancelled</MenuItem>}
          {deleteItem}
          {lockItem}
        </>
      );
      break;
    case 'bill':
      if (canPost) primary.push(<ToolbarBtn key="open" onClick={() => run('convert_to_open')}>Convert to Open</ToolbarBtn>);
      if (unpaid) primary.push(<ToolbarBtn key="pay" icon={<CreditCard size={14} />} onClick={() => navigate(`/purchases/payments-made/new?billId=${d.id}&contactId=${d.contactId}`)}>Record Payment</ToolbarBtn>);
      more = (
        <>
          <MenuItem icon={<Repeat size={13} />} onClick={() => convert('recurring_bill')}>Make Recurring</MenuItem>
          {posted && <MenuItem onClick={() => convert('vendor_credit')}>Create Debit Notes</MenuItem>}
          {cloneItem}
          {d.status !== 'void' && voidItem}
          {journalItem}
          {deleteItem}
          {lockItem}
        </>
      );
      break;
    case 'recurring_invoice':
    case 'recurring_bill':
      primary.push(<ToolbarBtn key="new" icon={<FileText size={14} />} onClick={() => run('create_child')}>Create {kind === 'recurring_invoice' ? 'Invoice' : 'Bill'}</ToolbarBtn>);
      primary.push(d.status === 'active' ? <ToolbarBtn key="stop" onClick={() => run('stop')}>Stop</ToolbarBtn> : <ToolbarBtn key="resume" onClick={() => run('resume')}>Resume</ToolbarBtn>);
      more = (
        <>
          {cloneItem}
          {deleteItem}
        </>
      );
      break;
  }

  if (approvals && (d.status === 'draft' || d.status === 'rejected')) primary.unshift(<ToolbarBtn key="submit" icon={<Send size={14} />} onClick={() => run('submit_for_approval')}>Submit for Approval</ToolbarBtn>);
  if (approvals && d.status === 'pending_approval')
    primary.unshift(
      <ToolbarBtn key="approve" icon={<ThumbsUp size={14} />} onClick={() => run('approve')}>Approve</ToolbarBtn>,
      <ToolbarBtn key="reject" icon={<ThumbsDown size={14} />} onClick={() => setModal('reject')}>Reject</ToolbarBtn>,
    );

  const tabs: { value: string; label: string }[] = meta.recurring
    ? [
        { value: 'overview', label: 'Overview' },
        { value: 'activity', label: 'Recent Activities' },
      ]
    : [
        { value: 'document', label: kind === 'quote' ? 'Estimate Details' : 'Details' },
        ...(kind === 'quote' || kind === 'sales_order' || kind === 'delivery_challan' ? [{ value: 'invoices', label: 'Invoices' }] : []),
        ...(kind === 'purchase_order' ? [{ value: 'invoices', label: 'Bills' }] : []),
        ...(kind === 'invoice' || kind === 'bill' || kind === 'retainer_invoice' ? [{ value: 'payments', label: kind === 'retainer_invoice' ? 'Advances' : 'Payments' }] : []),
        ...(kind === 'credit_note' || kind === 'vendor_credit' ? [{ value: 'payments', label: sales ? 'Invoices Credited' : 'Bills Credited' }] : []),
        ...(meta.posts ? [{ value: 'journal', label: 'Journal' }] : []),
        { value: 'emails', label: 'Emails' },
        { value: 'comments', label: 'Comments' },
        { value: 'activity', label: 'Activity' },
      ];

  const contactEmail = d.contact?.email;
  return (
    <div className="flex h-full min-w-0 flex-1 flex-col">
      <div className="no-print flex items-center justify-between gap-2 border-b border-slate-200 px-3 py-2.5 sm:px-5">
        <div className="min-w-0">
          <Link to={meta.path} className="mb-0.5 inline-flex items-center gap-1 text-xs font-medium text-brand-700 lg:hidden">
            <ChevronLeft size={13} /> {meta.plural}
          </Link>
          <div className="truncate text-xs text-slate-500">{d.contactName}</div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="truncate text-lg">{meta.recurring ? d.profileName : d.number}</h1>
            {d.locked && <Lock size={14} className="text-amber-600" aria-label="Locked" />}
          </div>
        </div>
        <div className="flex items-center gap-1">
          <button className="btn-ghost w-8 px-0" title="Attachments" onClick={() => setTab('document')}>
            <Paperclip size={15} />
            {d.attachments.length > 0 && <span className="text-xxs">{d.attachments.length}</span>}
          </button>
          <button className="btn-ghost w-8 px-0" title="Comments" onClick={() => setTab('comments')}>
            <MessageSquare size={15} />
          </button>
          <button className="btn-ghost w-8 px-0 hover:text-red-500" title="Close" onClick={() => navigate(meta.path)}>
            <X size={18} />
          </button>
        </div>
      </div>
      <div className="no-print flex flex-wrap items-center border-b border-slate-200 bg-slate-50/60 px-1 text-[13px] sm:px-3">
        {!d.locked && d.status !== 'void' && (
          <ToolbarBtn icon={<Pencil size={14} />} onClick={() => navigate(`${meta.path}/${d.id}/edit`)}>
            Edit
          </ToolbarBtn>
        )}
        {!meta.recurring && !awaiting && (
          <Dropdown button={() => <ToolbarBtn icon={<Mail size={14} />}>Send <ChevronDown size={12} /></ToolbarBtn>}>
            <MenuItem onClick={() => setEmailOpen(true)}>Send Email</MenuItem>
            {(kind === 'quote' || kind === 'invoice') && <MenuItem onClick={() => setShareOpen(true)}>Share Link</MenuItem>}
          </Dropdown>
        )}
        {!awaiting && (kind === 'quote' || kind === 'invoice' || kind === 'sales_order' || kind === 'credit_note') && (
          <ToolbarBtn icon={<Share2 size={14} />} onClick={() => setShareOpen(true)}>
            Share
          </ToolbarBtn>
        )}
        {!meta.recurring && (
          <Dropdown button={() => <ToolbarBtn icon={<FileText size={14} />}>PDF/Print <ChevronDown size={12} /></ToolbarBtn>}>
            <MenuItem icon={<FileText size={13} />} onClick={() => printPage(`/print/doc/${d.id}`, { pdf: true, onError: (m) => toast.error(`PDF failed: ${m}`) })}>
              PDF
            </MenuItem>
            <MenuItem icon={<Printer size={13} />} onClick={() => printPage(`/print/doc/${d.id}`)}>
              Print
            </MenuItem>
          </Dropdown>
        )}
        {primary}
        <Dropdown align="right" button={() => <button className="btn-ghost h-9 rounded-none border-x border-slate-200 px-2.5" aria-label="More"><MoreHorizontal size={16} /></button>}>
          {more}
        </Dropdown>
      </div>

      <div className="flex-1 overflow-y-auto px-3 py-4 sm:px-5">
        {d.related.salesOrder && kind === 'invoice' && (
          <details className="mb-3 rounded-md border border-slate-200 bg-slate-50 px-3 py-2">
            <summary className="cursor-pointer text-[13px] font-medium">Associated sales orders (1)</summary>
            <div className="mt-2 flex items-center gap-4 text-[13px]">
              <Link className="link" to={`/sales/sales-orders/${d.related.salesOrder.id}`}>
                {d.related.salesOrder.number}
              </Link>
              <span>{fmtDate(d.related.salesOrder.date)}</span>
              <Status status={d.related.salesOrder.status} />
              <span>{moneyIn(d.related.salesOrder.total, d.related.salesOrder.currencyCode)}</span>
            </div>
          </details>
        )}
        {kind === 'sales_order' && (
          <div className="mb-3 flex flex-wrap gap-6 rounded-md border border-slate-200 px-4 py-2.5 text-[13px]">
            <span>
              Order Status: <Status status={d.status} />
            </span>
            <span>
              Invoice: <Status status={d.invoiceStatus || 'not_invoiced'} />
            </span>
            <span>
              Payment: <Status status={d.paymentStatus || 'unpaid'} />
            </span>
            <span>
              Shipment: <Status status={d.shipmentStatus || 'pending'} />
            </span>
          </div>
        )}
        {(kind === 'quote' || kind === 'invoice' || kind === 'sales_order' || kind === 'credit_note') && <CustomerActivity response={d.customerResponse} viewedAt={d.viewedAt} />}
        {kind === 'invoice' && <InvoiceNotices invoiceId={d.id} />}
        {kind === 'bill' && unpaid && d.balance > 0 && <BillCredits d={d} />}
        {approvals && <WhatsNext d={d} kind={kind} run={run} onReject={() => setModal('reject')} onSend={() => setEmailOpen(true)} onEdit={() => navigate(`${meta.path}/${d.id}/edit`)} />}
        {kind === 'invoice' && unpaid && (
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-sky-200 bg-sky-50 px-4 py-2.5 text-[13px]">
            <span>
              <span className="font-semibold">What's next?</span> {d.sentAt ? 'Record the payment once you receive it.' : 'Send this invoice to your client or record a payment for it.'}
            </span>
            <span className="flex gap-2">
              {!d.sentAt && (
                <button className="btn-secondary btn-sm" onClick={() => setEmailOpen(true)}>
                  Send Invoice
                </button>
              )}
              <button className="btn-primary btn-sm" onClick={() => navigate(`/sales/payments-received/new?invoiceId=${d.id}&contactId=${d.contactId}`)}>
                Record Payment
              </button>
            </span>
          </div>
        )}
        {d.writeOff && <div className="mb-3 rounded-md border border-amber-200 bg-amber-50 px-4 py-2 text-[13px]">Written off {moneyIn(d.writeOff.amount, d.currencyCode)} on {fmtDate(d.writeOff.date)}{d.writeOff.reason ? ` · ${d.writeOff.reason}` : ''}</div>}

        <CurrencyFacts x={d} amounts={[['Total', d.total], ...(['invoice', 'bill', 'credit_note', 'vendor_credit'].includes(d.kind) && !isUnposted(d.status) ? ([[d.kind === 'credit_note' || d.kind === 'vendor_credit' ? 'Credits remaining' : 'Balance due', d.balance]] as [string, number][]) : [])]} />
        <Tabs tabs={tabs} value={tab} onChange={setTab} className="no-print mb-4" />

        {tab === 'document' && (
          <div className="space-y-4">
            <div className="no-print flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Pill status={d.status} />
                {d.sentAt && <span className="text-xs text-slate-500">Sent {fmtDateTime(d.sentAt)}</span>}
              </div>
              <div className="flex items-center gap-4">
                <label className="flex cursor-pointer items-center gap-2 text-[13px] italic text-slate-600">
                  Show PDF View
                  <button type="button" role="switch" aria-checked={pdfView} onClick={() => setPdfView((v) => !v)} className={clsx('relative h-5 w-9 rounded-full transition-colors', pdfView ? 'bg-brand-600' : 'bg-slate-300')}>
                    <span className={clsx('absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all', pdfView ? 'left-[18px]' : 'left-0.5')} />
                  </button>
                </label>
                {pdfView && <CustomizeMenu doc={d} kind={kind} />}
              </div>
            </div>
            {pdfView ? <DocPdf d={d} preferences={preferences} /> : <DocSummary d={d} />}
            <MoreInformation d={d} />
          </div>
        )}
        {tab === 'overview' && <RecurringOverview d={d} />}
        {tab === 'invoices' && <ChildList docs={d.related.children.filter((c) => c.kind === (kind === 'purchase_order' ? 'bill' : 'invoice') || (kind === 'quote' && c.kind === 'sales_order'))} />}
        {tab === 'payments' && <PaymentsTab d={d} kind={kind} />}
        {tab === 'journal' && <JournalTable journals={d.journals} />}
        {tab === 'emails' && <MailLog entityId={d.id} compact emptyText={`No emails sent for this ${meta.label.toLowerCase()} yet.`} />}
        {tab === 'comments' && <Comments entityType={kind} entityId={d.id} />}
        {tab === 'activity' && <Timeline entityId={d.id} />}
      </div>

      {emailOpen && (
        <EmailModal
          open
          onClose={() => setEmailOpen(false)}
          title={`Email To ${d.contactName}`}
          to={contactEmail ? [contactEmail] : d.emailRecipients}
          subject={`${meta.label} - ${d.number} from ${org.name}`}
          body={`Dear ${d.contactName},\n\nThank you for your business. Your ${meta.label.toLowerCase()} ${d.number} is attached as a PDF.\n\n${meta.label.toUpperCase()} AMOUNT: ${moneyIn(d.total, d.currencyCode)}${d.dueDate ? `\nDUE DATE: ${fmtDate(d.dueDate)}` : ''}\n\nRegards,\n${org.name}`}
          contactId={d.contactId}
          entityType={kind}
          entityId={d.id}
          attachmentOptions={[{ key: 'pdf', label: `Attach ${pdfLabel(kind)}` }]}
        />
      )}
      {shareOpen && <ShareModal open onClose={() => setShareOpen(false)} entityType={kind} entityId={d.id} title={meta.label} />}
      {modal === 'reject' && (
        <RejectModal
          label={meta.label}
          onClose={() => setModal(null)}
          onSubmit={(reason) => {
            run('reject', { reason });
            setModal(null);
          }}
        />
      )}
      {modal === 'refund' && <RefundModal d={d} onClose={() => setModal(null)} accounts={accounts} />}
      {modal === 'apply' && <ApplyCreditsModal d={d} onClose={() => setModal(null)} />}
      {modal === 'writeoff' && (
        <WriteOffModal
          d={d}
          onClose={() => setModal(null)}
          onSubmit={(body) => {
            run('write_off', body);
            setModal(null);
          }}
        />
      )}
      {modal === 'expected' && (
        <ExpectedDateModal
          d={d}
          onClose={() => setModal(null)}
          onSubmit={(date) => {
            run('expected_payment_date', { date });
            setModal(null);
          }}
        />
      )}
      {modal === 'cancelItems' && (
        <CancelItemsModal
          d={d}
          onClose={() => setModal(null)}
          onSubmit={(lineIds) => {
            run('cancel_items', { lineIds });
            setModal(null);
          }}
        />
      )}
      {confirm.node}
    </div>
  );
}

// ------------------------------------------------------------ approval workflow

const NEXT_STEP: Partial<Record<DocKind, { action: string; label: string; send: boolean }>> = {
  quote: { action: 'mark_sent', label: 'Mark as Sent', send: true },
  sales_order: { action: 'confirm', label: 'Mark as Confirmed', send: true },
  invoice: { action: 'mark_sent', label: 'Mark as Sent', send: true },
  credit_note: { action: 'convert_to_open', label: 'Convert to Open', send: true },
  purchase_order: { action: 'mark_sent', label: 'Mark as Issued', send: true },
  bill: { action: 'convert_to_open', label: 'Convert to Open', send: false },
  vendor_credit: { action: 'convert_to_open', label: 'Convert to Open', send: false },
};

function WhatsNext({ d, kind, run, onReject, onSend, onEdit }: { d: TxnDoc; kind: DocKind; run: (a: string) => void; onReject: () => void; onSend: () => void; onEdit: () => void }) {
  const label = DOC_META[kind].label;
  const next = NEXT_STEP[kind];
  let text: ReactNode = null;
  let buttons: ReactNode = null;
  if (d.status === 'draft') {
    text = `Submit this ${label} for approval. As the approver, you can approve it.`;
    buttons = (
      <>
        <button className="btn-primary btn-sm" onClick={() => run('submit_for_approval')}>Submit for Approval</button>
        <button className="btn-secondary btn-sm" onClick={() => run('approve')}>Approve</button>
      </>
    );
  } else if (d.status === 'pending_approval') {
    text = `This ${label} is pending approval. Approve it to continue, or reject it with a reason.`;
    buttons = (
      <>
        <button className="btn-primary btn-sm" onClick={() => run('approve')}>Approve</button>
        <button className="btn-secondary btn-sm" onClick={onReject}>Reject</button>
      </>
    );
  } else if (d.status === 'rejected') {
    text = (
      <>
        This {label} was rejected{d.rejection?.at ? ` on ${fmtDateTime(d.rejection.at)}` : ''}.{d.rejection?.reason && <> Reason: <span className="font-medium">{d.rejection.reason}</span>.</>} Make the changes and submit it again.
      </>
    );
    buttons = (
      <>
        <button className="btn-primary btn-sm" onClick={() => run('submit_for_approval')}>Submit for Approval</button>
        <button className="btn-secondary btn-sm" onClick={onEdit}>Edit</button>
      </>
    );
  } else if (d.status === 'approved' && next) {
    text = `This ${label} has been approved${d.approvedAt ? ` on ${fmtDateTime(d.approvedAt)}` : ''}. ${next.send ? `Send it now or ${next.label.toLowerCase()}.` : `${next.label} to record it in your books.`}`;
    buttons = (
      <>
        {next.send && <button className="btn-primary btn-sm" onClick={onSend}>Send {label}</button>}
        <button className={next.send ? 'btn-secondary btn-sm' : 'btn-primary btn-sm'} onClick={() => run(next.action)}>{next.label}</button>
      </>
    );
  }
  if (!text) return null;
  return (
    <div className="no-print mb-3 rounded-md border border-slate-200 bg-white px-5 py-3.5 shadow-sm">
      <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-slate-800">
        <Sparkles size={14} className="text-violet-500" /> What's next?
      </div>
      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-2 text-[13px] text-slate-700">
        <span>{text}</span>
        <span className="flex gap-2">{buttons}</span>
      </div>
    </div>
  );
}

function RejectModal({ label, onClose, onSubmit }: { label: string; onClose: () => void; onSubmit: (reason: string) => void }) {
  const [reason, setReason] = useState('');
  return (
    <Modal
      open
      onClose={onClose}
      title={`Reject ${label}`}
      footer={
        <>
          <button className="btn-danger" onClick={() => onSubmit(reason)}>Reject</button>
          <button className="btn-secondary" onClick={onClose}>Cancel</button>
        </>
      }
    >
      <Field label="Reason for rejection">
        <textarea className="input" rows={3} autoFocus value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Tell the submitter what needs to change" />
      </Field>
    </Modal>
  );
}

function ToolbarBtn({ children, icon, onClick }: { children: ReactNode; icon?: ReactNode; onClick?: () => void }) {
  return (
    <button type="button" onClick={onClick} className="inline-flex h-9 items-center gap-1.5 border-r border-slate-200 px-3 text-slate-700 hover:bg-white hover:text-brand-700">
      {icon}
      {children}
    </button>
  );
}

function MoreInformation({ d }: { d: DocDetailData }) {
  const r = d.related;
  const links: { label: string; doc?: TxnDoc }[] = [
    { label: 'Estimate', doc: r.quote },
    { label: 'Sales Order', doc: r.salesOrder },
    { label: 'Delivery Challan', doc: r.deliveryChallan },
    { label: 'Purchase Order', doc: r.purchaseOrder },
    { label: 'Invoice', doc: r.invoice },
    { label: 'Recurring Profile', doc: r.profile },
  ];
  const shown = links.filter((l) => l.doc);
  return (
    <div className="no-print mx-auto max-w-[820px] rounded-md border border-slate-200 p-4">
      <div className="mb-2 font-semibold">More Information</div>
      <div className="grid gap-x-8 md:grid-cols-2">
        <KV k="Salesperson" v={d.salesperson} />
        <KV k="Project" v={d.projectName} />
        <KV k="Payment Terms" v={PAYMENT_TERMS.find((t) => t.value === d.paymentTerms)?.label} />
        <KV k="Expected Payment" v={fmtDate(d.expectedPaymentDate)} />
        <KV k="Currency" v={d.currencyCode || 'INR'} />
        {(d.currencyCode || 'INR') !== 'INR' && <KV k="Exchange Rate" v={rateLabel(d.currencyCode!, d.exchangeRate || 1)} />}
        {shown.map((l) => (
          <KV
            key={l.label}
            k={`Associated ${l.label}`}
            v={
              <Link className="link" to={`${DOC_META[l.doc!.kind].path}/${l.doc!.id}`}>
                {l.doc!.number || l.doc!.profileName}
              </Link>
            }
          />
        ))}
        <KV k="Email Recipients" v={d.emailRecipients.join(', ')} />
      </div>
      {d.attachments.length > 0 && (
        <div className="mt-3">
          <div className="mb-1 text-xs font-semibold uppercase text-slate-500">Attachments</div>
          {d.attachments.map((a) => (
            <a key={a.id} href={a.url} target="_blank" rel="noreferrer" className="link mr-4 inline-flex items-center gap-1 text-[13px]">
              <Paperclip size={12} /> {a.name}
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

function ChildList({ docs }: { docs: TxnDoc[] }) {
  const navigate = useNavigate();
  if (!docs.length) return <div className="py-8 text-center text-slate-400">No associated documents yet.</div>;
  return (
    <table className="table">
      <thead>
        <tr>
          <th>Date</th>
          <th>Number</th>
          <th>Type</th>
          <th>Status</th>
          <th className="text-right">Amount</th>
          <th className="text-right">Balance</th>
        </tr>
      </thead>
      <tbody>
        {docs.map((c) => (
          <tr key={c.id} className="row-link" onClick={() => navigate(`${DOC_META[c.kind].path}/${c.id}`)}>
            <td>{fmtDate(c.date)}</td>
            <td className="text-brand-600">{c.number}</td>
            <td>
              {DOC_META[c.kind].label}
              {c.manuallyAdded && <span className="ml-1 text-xxs text-slate-400">(Manually Added)</span>}
            </td>
            <td>
              <Status status={c.status} dueDate={c.dueDate} />
            </td>
            <td className="text-right">{moneyIn(c.total, c.currencyCode)}</td>
            <td className="text-right">{moneyIn(c.balance, c.currencyCode)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function RecurringOverview({ d }: { d: DocDetailData }) {
  const navigate = useNavigate();
  const childKind = d.kind === 'recurring_invoice' ? 'invoice' : 'bill';
  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)]">
      <div>
        <div className="rounded-md border border-slate-200 p-4">
          <div className="mb-3 flex items-center gap-3">
            <Pill status={d.status} />
            <span className="text-lg font-semibold">{moneyIn(d.total, d.currencyCode)}</span>
            <span className="text-slate-500">· {frequencyLabel(d.repeatEvery)}</span>
          </div>
          <KV k="Profile Name" v={d.profileName} />
          <KV k={d.kind === 'recurring_invoice' ? 'Client' : 'Supplier'} v={d.contactName} />
          <KV k="Start Date" v={fmtDate(d.startOn)} />
          <KV k="End Date" v={d.neverExpires ? 'Never Expires' : fmtDate(d.endsOn)} />
          <KV k="Next Date" v={d.status === 'active' ? fmtDate(d.nextDate) : '-'} />
          <KV k="Last Generated" v={fmtDate(d.lastGeneratedDate)} />
          <KV k="Payment Terms" v={PAYMENT_TERMS.find((t) => t.value === d.paymentTerms)?.label} />
          <KV k="Salesperson" v={d.salesperson} />
          <KV k={`${DOC_META[childKind].plural} Created`} v={String(d.childCount ?? d.related.children.length)} />
          <div className="mt-3 rounded bg-slate-50 p-2 text-xs text-slate-600">{d.createAsDraft ? `${DOC_META[childKind].plural} will be created as drafts. You can review and send them.` : `${DOC_META[childKind].plural} will be created and saved as open.`}</div>
        </div>
        <div className="mt-4 rounded-md border border-slate-200 p-4 text-[13px]">
          <div className="mb-1 font-semibold">Address</div>
          <AddressBlock a={d.billingAddress} />
          {(d.customerNotes || d.notes) && (
            <>
              <div className="mb-1 mt-3 font-semibold">Notes</div>
              <div className="whitespace-pre-wrap text-slate-600">{d.customerNotes || d.notes}</div>
            </>
          )}
        </div>
      </div>
      <div>
        <div className="mb-2 flex items-center justify-between">
          <div className="font-semibold">All Child {DOC_META[childKind].plural}</div>
        </div>
        <table className="table rounded-md border border-slate-200">
          <thead>
            <tr>
              <th>Date</th>
              <th>{DOC_META[childKind].numberLabel}</th>
              <th>Status</th>
              <th className="text-right">Amount</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {d.related.children.map((c) => (
              <tr key={c.id} className="row-link" onClick={() => navigate(`${DOC_META[c.kind].path}/${c.id}`)}>
                <td>{fmtDate(c.date)}</td>
                <td>
                  <span className="text-brand-600">{c.number}</span>
                  {c.manuallyAdded && <div className="text-xxs text-slate-400">Manually Added</div>}
                </td>
                <td>
                  <Status status={c.status} dueDate={c.dueDate} />
                </td>
                <td className="text-right">{moneyIn(c.total, c.currencyCode)}</td>
                <td className="text-right">
                  {!['paid', 'void'].includes(c.status) && !isUnposted(c.status) && (
                    <button
                      className="link text-xs"
                      onClick={(e) => {
                        e.stopPropagation();
                        navigate(childKind === 'invoice' ? `/sales/payments-received/new?invoiceId=${c.id}&contactId=${c.contactId}` : `/purchases/payments-made/new?billId=${c.id}&contactId=${c.contactId}`);
                      }}
                    >
                      Record Payment
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {!d.related.children.length && (
              <tr>
                <td colSpan={5} className="py-6 text-center text-slate-400">
                  No {DOC_META[childKind].plural.toLowerCase()} created yet. They are generated automatically on each due date.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function PaymentsTab({ d, kind }: { d: DocDetailData; kind: DocKind }) {
  const navigate = useNavigate();
  const remove = useAction((appId: string) => api(`/docs/${d.id}/credit-applications/${appId}`, { method: 'DELETE' }), 'Credit removed');
  if (kind === 'credit_note' || kind === 'vendor_credit')
    return (
      <div className="space-y-6">
        <table className="table">
          <thead>
            <tr>
              <th>Date</th>
              <th>{kind === 'credit_note' ? 'Invoice#' : 'Bill#'}</th>
              <th className="text-right">Amount Credited</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {d.related.appliedTo.map((a) => (
              <tr key={a.id}>
                <td>{fmtDate(a.date)}</td>
                <td>{a.number}</td>
                <td className="text-right">{moneyIn(a.amount, d.currencyCode)}</td>
                <td className="text-right">
                  <button className="text-slate-400 hover:text-red-500" onClick={() => remove.mutate(a.id)} aria-label="Remove">
                    <Trash2 size={13} />
                  </button>
                </td>
              </tr>
            ))}
            {!d.related.appliedTo.length && (
              <tr>
                <td colSpan={4} className="py-6 text-center text-slate-400">
                  Credits have not been applied yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
        {d.refunds.length > 0 && (
          <div>
            <div className="mb-2 font-semibold">Refunds</div>
            <table className="table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Mode</th>
                  <th>Reference#</th>
                  <th className="text-right">Amount</th>
                </tr>
              </thead>
              <tbody>
                {d.refunds.map((r) => (
                  <tr key={r.id}>
                    <td>{fmtDate(r.date)}</td>
                    <td>{r.mode}</td>
                    <td>{r.referenceNumber}</td>
                    <td className="text-right">{moneyIn(r.amount, d.currencyCode)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    );
  const base = kind === 'invoice' || kind === 'retainer_invoice' ? '/sales/payments-received' : '/purchases/payments-made';
  return (
    <div className="space-y-6">
      <table className="table">
        <thead>
          <tr>
            <th>Date</th>
            <th>Payment#</th>
            <th>Mode</th>
            <th>Status</th>
            <th className="text-right">Amount</th>
          </tr>
        </thead>
        <tbody>
          {d.related.payments.map((p) => (
            <tr key={p.id} className="row-link" onClick={() => navigate(`${base}/${p.id}`)}>
              <td>{fmtDate(p.date)}</td>
              <td className="text-brand-600">{p.number}</td>
              <td>{p.mode}</td>
              <td>
                <Status status={p.status} />
              </td>
              <td className="text-right">{moneyIn(p.amount, d.currencyCode)}</td>
            </tr>
          ))}
          {d.related.creditsApplied.map((c) => (
            <tr key={c.id}>
              <td>{fmtDate(c.date)}</td>
              <td>{c.creditNumber}</td>
              <td>Credits Applied</td>
              <td />
              <td className="text-right">{moneyIn(c.amount, d.currencyCode)}</td>
            </tr>
          ))}
          {!d.related.payments.length && !d.related.creditsApplied.length && (
            <tr>
              <td colSpan={5} className="py-6 text-center text-slate-400">
                No payments recorded yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

function RefundModal({ d, onClose, accounts }: { d: DocDetailData; onClose: () => void; accounts: ReturnType<typeof useBoot>['accounts'] }) {
  const [f, setF] = useState({ amount: String(d.balance), date: today(), mode: 'Cash', referenceNumber: '', accountId: 'acc_petty_cash', description: '' });
  const fx = usePaymentRate(d.currencyCode, f.date);
  const save = useAction(() => api(`/docs/${d.id}/refunds`, { body: { ...f, ...(fx.foreign ? { exchangeRate: fx.rate } : {}) } }), 'Refund recorded');
  return (
    <Modal
      open
      onClose={onClose}
      title={`Refund (${d.number})`}
      width="max-w-2xl"
      footer={
        <>
          <button className="btn-primary" onClick={() => save.mutate(undefined, { onSuccess: onClose })}>
            Save
          </button>
          <button className="btn-secondary" onClick={onClose}>
            Cancel
          </button>
        </>
      }
    >
      <div className="mb-4 flex gap-8 text-[13px]">
        <div>
          <div className="text-xs text-slate-500">{d.kind === 'credit_note' ? 'Client Name' : 'Supplier Name'}</div>
          <div className="font-medium">{d.contactName}</div>
        </div>
        <div>
          <div className="text-xs text-slate-500">Credit Note Number</div>
          <div className="font-medium">{d.number}</div>
        </div>
      </div>
      <div className="space-y-3">
        <Field label="Amount" required hint={`Balance : ${moneyIn(d.balance, d.currencyCode)}`}>
          <MoneyInput prefix={fx.code} value={f.amount} onChange={(v) => setF({ ...f, amount: v })} />
        </Field>
        <Field label="Refunded On" required>
          <DateInput value={f.date} onChange={(v) => setF({ ...f, date: v })} />
        </Field>
        {fx.foreign && (
          <Field label="Exchange Rate" required hint="Rate on the refund date. The difference from the credit's rate is posted as an exchange gain or loss.">
            <PaymentRateField fx={fx} amount={Number(f.amount) || 0} />
          </Field>
        )}
        <Field label="Payment Mode">
          <Select value={f.mode} onChange={(e) => setF({ ...f, mode: e.target.value })} options={PAYMENT_MODES.map((m) => ({ value: m, label: m }))} />
        </Field>
        <Field label="Reference#">
          <input className="input" value={f.referenceNumber} onChange={(e) => setF({ ...f, referenceNumber: e.target.value })} />
        </Field>
        <Field label={d.kind === 'credit_note' ? 'From Account' : 'Deposit To'} required>
          <AccountSelect accounts={accounts} value={f.accountId} onChange={(v) => setF({ ...f, accountId: v })} filter={(a) => ['cash', 'bank', 'credit_card'].includes(a.subType)} />
        </Field>
        <Field label="Description">
          <textarea className="input" rows={2} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} />
        </Field>
      </div>
    </Modal>
  );
}

type VendorCredit = { id: string; source: 'credit' | 'payment'; number: string; date: string; available: number };

/** the "Credits Available" strip on a bill: vendor credits and unused payments/advances can be applied here. */
function BillCredits({ d }: { d: DocDetailData }) {
  const { data: credits = [] } = useApi<TxnDoc[]>(`/docs${qs({ kind: 'vendor_credit', contactId: d.contactId, status: 'open' })}`);
  const { data: payments = [] } = useApi<{ id: string; number: string; date: string; unusedAmount: number; status: string }[]>(`/payments-made${qs({ contactId: d.contactId })}`);
  const [open, setOpen] = useState(false);
  const list: VendorCredit[] = [
    ...credits.filter((c) => c.balance > 0).map((c) => ({ id: c.id, source: 'credit' as const, number: c.number, date: c.date, available: c.balance })),
    ...payments.filter((p) => p.status === 'paid' && p.unusedAmount > 0).map((p) => ({ id: p.id, source: 'payment' as const, number: `Payment #${p.number}`, date: p.date, available: p.unusedAmount })),
  ];
  const total = list.reduce((s2, c) => s2 + c.available, 0);
  if (!list.length) return null;
  return (
    <>
      <div className="mb-3 flex items-center justify-between rounded-md border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-[13px]">
        <span>
          <span className="font-semibold">Credits Available:</span> {moneyIn(total, d.currencyCode)} from {list.length} credit{list.length === 1 ? '' : 's'} and advance payment{list.length === 1 ? '' : 's'}.
        </span>
        <button className="btn-primary btn-sm" onClick={() => setOpen(true)}>
          Apply
        </button>
      </div>
      {open && <ApplyToBillModal d={d} list={list} onClose={() => setOpen(false)} />}
    </>
  );
}

function ApplyToBillModal({ d, list, onClose }: { d: DocDetailData; list: VendorCredit[]; onClose: () => void }) {
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const total = Object.values(amounts).reduce((s2, v) => s2 + (Number(v) || 0), 0);
  const save = useAction(async () => {
    for (const c of list) {
      const a = Number(amounts[c.id]) || 0;
      if (a <= 0) continue;
      if (c.source === 'credit') await api(`/docs/${c.id}/apply-credits`, { body: { applications: [{ invoiceId: d.id, amount: a }] } });
      else await api(`/payments-made/${c.id}/apply`, { body: { allocations: [{ docId: d.id, amount: a }] } });
    }
  }, 'Credits applied');
  return (
    <Modal
      open
      onClose={onClose}
      title={`Apply credits for ${d.number}`}
      width="max-w-3xl"
      footer={
        <>
          <button className="btn-primary" disabled={!total || total > d.balance + 0.004} onClick={() => save.mutate(undefined, { onSuccess: onClose })}>
            Save
          </button>
          <button className="btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <span className="ml-auto text-[13px]">
            Amount to Credit: <b>{moneyIn(total, d.currencyCode)}</b> · Bill Balance: <b>{moneyIn(d.balance - total, d.currencyCode)}</b>
          </span>
        </>
      }
    >
      <table className="table">
        <thead>
          <tr>
            <th>Credit Info</th>
            <th>Date</th>
            <th className="text-right">Credits Available</th>
            <th className="w-36 text-right">Amount to Credit</th>
          </tr>
        </thead>
        <tbody>
          {list.map((c) => (
            <tr key={c.id}>
              <td>
                {c.number}
                <div className="text-xxs text-slate-500">{c.source === 'credit' ? 'Debit Note' : 'Excess payment'}</div>
              </td>
              <td>{fmtDate(c.date)}</td>
              <td className="text-right tabular-nums">{moneyIn(c.available, d.currencyCode)}</td>
              <td>
                <input type="number" className="input text-right" value={amounts[c.id] ?? ''} onChange={(e) => setAmounts({ ...amounts, [c.id]: e.target.value })} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Modal>
  );
}

function ApplyCreditsModal({ d, onClose }: { d: DocDetailData; onClose: () => void }) {
  const target = d.kind === 'credit_note' ? 'invoice' : 'bill';
  const { data = [] } = useApi<TxnDoc[]>(`/docs${qs({ kind: target, contactId: d.contactId, status: 'unpaid' })}`);
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const total = Object.values(amounts).reduce((s, v) => s + (Number(v) || 0), 0);
  const save = useAction(() => api(`/docs/${d.id}/apply-credits`, { body: { applications: Object.entries(amounts).map(([invoiceId, amount]) => ({ invoiceId, amount: Number(amount) })) } }), 'Credits applied');
  return (
    <Modal
      open
      onClose={onClose}
      title={`Apply credits from ${d.number}`}
      width="max-w-3xl"
      footer={
        <>
          <button className="btn-primary" disabled={!total} onClick={() => save.mutate(undefined, { onSuccess: onClose })}>
            Save
          </button>
          <button className="btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <span className="ml-auto text-[13px]">
            Amount to Credit: <b>{moneyIn(total, d.currencyCode)}</b> · Remaining credits: <b>{moneyIn(d.balance - total, d.currencyCode)}</b>
          </span>
        </>
      }
    >
      <table className="table">
        <thead>
          <tr>
            <th>{target === 'invoice' ? 'Invoice#' : 'Bill#'}</th>
            <th>Date</th>
            <th className="text-right">Amount</th>
            <th className="text-right">Balance</th>
            <th className="w-36 text-right">Amount to Credit</th>
          </tr>
        </thead>
        <tbody>
          {data.map((i) => (
            <tr key={i.id}>
              <td>{i.number}</td>
              <td>{fmtDate(i.date)}</td>
              <td className="text-right">{moneyIn(i.total, i.currencyCode)}</td>
              <td className="text-right">{moneyIn(i.balance, i.currencyCode)}</td>
              <td>
                <input type="number" className="input text-right" value={amounts[i.id] ?? ''} onChange={(e) => setAmounts({ ...amounts, [i.id]: e.target.value })} />
              </td>
            </tr>
          ))}
          {!data.length && (
            <tr>
              <td colSpan={5} className="py-6 text-center text-slate-400">
                There are no unpaid {target}s for {d.contactName}.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </Modal>
  );
}

function WriteOffModal({ d, onClose, onSubmit }: { d: DocDetailData; onClose: () => void; onSubmit: (b: { date: string; reason: string }) => void }) {
  const [date, setDate] = useState(today());
  const [reason, setReason] = useState('');
  return (
    <Modal open onClose={onClose} title={`Write off ${d.number}`} footer={<><button className="btn-danger" onClick={() => onSubmit({ date, reason })}>Write Off</button><button className="btn-secondary" onClick={onClose}>Cancel</button></>}>
      <div className="space-y-3">
        <div className="text-[13px]">
          Write off the balance of <b>{moneyIn(d.balance, d.currencyCode)}</b> as a bad debt.
        </div>
        <Field label="Write Off Date" required>
          <DateInput value={date} onChange={setDate} />
        </Field>
        <Field label="Reason">
          <textarea className="input" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
      </div>
    </Modal>
  );
}

function ExpectedDateModal({ d, onClose, onSubmit }: { d: DocDetailData; onClose: () => void; onSubmit: (date: string) => void }) {
  const [date, setDate] = useState(d.expectedPaymentDate || d.dueDate || today());
  return (
    <Modal open onClose={onClose} title="Expected Payment Date" footer={<><button className="btn-primary" onClick={() => onSubmit(date)}>Save</button><button className="btn-secondary" onClick={onClose}>Cancel</button></>}>
      <Field label="Expected Payment Date">
        <DateInput value={date} onChange={setDate} />
      </Field>
    </Modal>
  );
}

function CancelItemsModal({ d, onClose, onSubmit }: { d: DocDetailData; onClose: () => void; onSubmit: (ids: string[]) => void }) {
  const [sel, setSel] = useState<string[]>([]);
  return (
    <Modal open onClose={onClose} title="Cancel Items" footer={<><button className="btn-danger" disabled={!sel.length} onClick={() => onSubmit(sel)}>Cancel Items</button><button className="btn-secondary" onClick={onClose}>Close</button></>}>
      <div className="space-y-2">
        {d.lineItems.map((l) => (
          <label key={l.id} className="flex items-center gap-2 text-[13px]">
            <input type="checkbox" className="accent-brand-600" checked={sel.includes(l.id)} onChange={(e) => setSel(e.target.checked ? [...sel, l.id] : sel.filter((x) => x !== l.id))} />
            {l.name} · {l.quantity} × {moneyIn(l.rate, d.currencyCode)}
          </label>
        ))}
      </div>
    </Modal>
  );
}
