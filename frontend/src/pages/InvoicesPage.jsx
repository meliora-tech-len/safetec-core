import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  getInvoices, getInvoiceYears, getEntities, downloadInvoicePdf, downloadInvoicesBulk, updateInvoice, deleteInvoice,
  uploadInvoiceAttachment, deleteInvoiceAttachment, viewInvoiceAttachment,
} from '../services/api'
import { formatCurrency, formatDate, statusBadgeClass, statusLabel, errorMessage, yearOptions } from '../utils/helpers'
import { Plus, Search, X, FileText, Download, EyeOff, Send, CheckCircle, Trash2, Upload, ChevronDown, FileArchive, Files, Scissors, Paperclip, Eye } from 'lucide-react'
import ImportPOModal from '../components/ImportPOModal'
import SplitPOModal from '../components/SplitPOModal'
import ExportButton from '../components/ExportButton'
import DeleteModal from '../components/DeleteModal'
import { useTheme } from '../hooks/useTheme'
import toast from 'react-hot-toast'
import { useAuth } from '../hooks/useAuth'
import { useEntityFilter } from '../hooks/useEntityFilter'
import { useSessionState } from '../hooks/useSessionState'
import SortableHeader, { useSort, applySort } from '../components/SortableHeader'

// Pull the Tradekor PO number ("POH…") out of an invoice — the importer stamps it
// in the notes ("PO Ref: POH…") and in the header line item ("MINE POH … - TDK/…").
function extractPOH(inv) {
  const fromNotes = (inv?.notes || '').match(/POH\s*\d+/i)
  if (fromNotes) return fromNotes[0].replace(/\s+/g, '').toUpperCase()
  const header = (inv?.line_items || []).find(li => li.line_type === 'header')
  const m = (header?.description || '').match(/POH\s*\d+/i)
  return m ? m[0].replace(/\s+/g, '').toUpperCase() : ''
}

// True when an invoice came from a Tradekor PO import (Obhi/Safetec/Bokamosho).
function isPoImport(inv) {
  return !!extractPOH(inv)
}

// A short, human-readable line describing what an invoice is for — so the list
// is scannable without opening each one. Prefer the header line (section title /
// PO reference), then the first real item line, then any line with text.
function invoiceDescription(inv) {
  const items = inv?.line_items || []
  const text = (li) => (li?.description || '').trim()
  const header = items.find(li => li.line_type === 'header' && text(li))
  if (header) return text(header)
  const firstItem = items.find(li => li.line_type === 'item' && text(li))
  if (firstItem) return text(firstItem)
  const anyLine = items.find(li => text(li))
  return anyLine ? text(anyLine) : ''
}

import { MONTHS_SHORT_1 as MONTHS } from '../utils/helpers'
const now = new Date()

export default function InvoicesPage({ docType = 'invoice' }) {
  const { isAdmin } = useAuth()
  const [allInvoices, setAllInvoices] = useState([])
  const [entities, setEntities] = useState([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const loadSeqRef = useRef(0)
  const [filterEntity, setFilterEntity] = useEntityFilter()
  const [filterStatus, setFilterStatus] = useState('')
  const [filterMonth, setFilterMonth] = useSessionState('period:invoices:month', now.getMonth() + 1) // '' = all months
  const [filterYear, setFilterYear] = useSessionState('period:invoices:year', now.getFullYear())
  const [showCancelled, setShowCancelled] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState(null)
  const [showImportPO, setShowImportPO] = useState(false)
  const [showSplitPO, setShowSplitPO] = useState(false)
  const [selectedIds, setSelectedIds] = useState(new Set())  // rows ticked for bulk actions (mark-paid / PDF download)
  const [payingBulk, setPayingBulk] = useState(false)
  const [downloadingBulk, setDownloadingBulk] = useState(false)
  const [attachBusyId, setAttachBusyId] = useState(null)
  const [pdfMenuOpenId, setPdfMenuOpenId] = useState(null)
  const attachInputRef = useRef(null)
  const attachTargetId = useRef(null)
  const navigate = useNavigate()
  const { theme } = useTheme()

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 400)
    return () => clearTimeout(t)
  }, [search])

  const load = useCallback(() => {
    const seq = ++loadSeqRef.current
    setLoading(true)
    const params = { document_type: docType, limit: 500 }
    if (filterEntity) params.entity_id = filterEntity
    if (debouncedSearch) params.search = debouncedSearch
    if (filterMonth) params.month = filterMonth
    if (filterYear) params.year = filterYear
    getInvoices(params)
      .then(r => { if (loadSeqRef.current === seq) setAllInvoices(r.data) })
      .finally(() => { if (loadSeqRef.current === seq) setLoading(false) })
  }, [docType, filterEntity, debouncedSearch, filterMonth, filterYear])

  useEffect(() => { load(); return () => { loadSeqRef.current++ } }, [load])
  useEffect(() => { getEntities().then(r => setEntities(r.data)) }, [])
  // Years that have documents of this type, so the picker offers them (SAF-42).
  const [docYears, setDocYears] = useState([])
  useEffect(() => {
    getInvoiceYears({ document_type: docType }).then(r => setDocYears(r.data)).catch(() => {})
  }, [docType])
  const years = yearOptions(now.getFullYear() - 3, [...docYears, filterYear])

  const stats = useMemo(() => {
    const s = { draft: 0, ready: 0, readyTotal: 0, sent: 0, sentTotal: 0, accepted: 0, acceptedTotal: 0, overdue: 0, overdueTotal: 0, paid: 0, paidTotal: 0, cancelled: 0 }
    for (const inv of allInvoices) {
      const total = parseFloat(inv.total) || 0
      if (inv.status === 'draft') s.draft++
      else if (inv.status === 'ready') { s.ready++; s.readyTotal += total }
      else if (inv.status === 'sent') { s.sent++; s.sentTotal += total }
      else if (inv.status === 'accepted') { s.accepted++; s.acceptedTotal += total }
      else if (inv.status === 'overdue') { s.overdue++; s.overdueTotal += total }
      else if (inv.status === 'paid') { s.paid++; s.paidTotal += total }
      else if (inv.status === 'cancelled') s.cancelled++
    }
    return s
  }, [allInvoices])

  // Keyed by document type — invoices, quotes and POs are separate tables to
  // the user even though they share this page.
  const { sort, onSort } = useSort('issue_date', 'desc', `invoices.${docType}`)

  const displayedInvoices = useMemo(() => {
    const filtered = allInvoices.filter(inv => {
      if (!showCancelled && inv.status === 'cancelled') return false
      if (filterStatus && inv.status !== filterStatus) return false
      return true
    })
    return applySort(filtered, sort, (item, col) => {
      if (col === 'recipient') return item.supplier?.name || item.customer?.name || ''
      if (col === 'entity_code') return item.entity?.code || ''
      if (col === 'description') return invoiceDescription(item)
      return item[col]
    })
  }, [allInvoices, showCancelled, filterStatus, sort])

  // Totals strip under the table — reflects the current filters/sort. Paid is
  // only settled invoices; Outstanding is everything else still owing (sent/
  // overdue/ready/draft); Overall is every non-cancelled invoice.
  const totals = useMemo(() => {
    let paid = 0, overall = 0
    for (const inv of displayedInvoices) {
      if (inv.status === 'cancelled') continue
      const total = parseFloat(inv.total) || 0
      overall += total
      if (inv.status === 'paid') paid += total
    }
    return { paid, outstanding: overall - paid, overall }
  }, [displayedInvoices])

  const handlePdf = async (e, inv, includeAttachment = true) => {
    e.stopPropagation()
    try {
      await downloadInvoicePdf(inv.id, inv.invoice_number, theme, includeAttachment)
      // PDF download advances draft → ready automatically on the backend; refresh list
      if (inv.status === 'draft') load()
    }
    catch { toast.error('Failed to generate PDF') }
  }

  const handleQuickStatus = async (e, inv, newStatus) => {
    e.stopPropagation()
    try {
      await updateInvoice(inv.id, { status: newStatus })
      toast.success(`Marked as ${statusLabel(newStatus)}`)
      load()
    } catch { toast.error('Failed to update status') }
  }

  // Patch a single invoice's fields in place, avoiding a full list refetch.
  const patchInvoice = (updated) => {
    setAllInvoices(list => list.map(i => i.id === updated.id ? { ...i, ...updated } : i))
  }

  // ── PO attachment (attach the split PO PDF to its generated invoice) ────────
  const openAttachPicker = (e, inv) => {
    e.stopPropagation()
    attachTargetId.current = inv.id
    if (attachInputRef.current) {
      attachInputRef.current.value = ''  // allow re-picking the same filename
      attachInputRef.current.click()
    }
  }

  const handleAttachFile = async (e) => {
    const file = e.target.files?.[0]
    const id = attachTargetId.current
    if (!file || !id) return
    setAttachBusyId(id)
    try {
      const formData = new FormData()
      formData.append('file', file)
      const { data } = await uploadInvoiceAttachment(id, formData)
      patchInvoice(data)
      toast.success('PO attached — it will be included when you download the PDF')
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setAttachBusyId(null)
      attachTargetId.current = null
    }
  }

  const handleViewAttachment = async (e, inv) => {
    e.stopPropagation()
    try { await viewInvoiceAttachment(inv.id) }
    catch (err) {
      // Only the stored PO document is unreachable; a blob 404 body can't be read
      // by errorMessage(), so say it plainly.
      if (err?.response?.status === 404) {
        toast.error('This PO document is no longer in storage — re-upload it to restore the file.')
      } else {
        toast.error(errorMessage(err))
      }
    }
  }

  const handleRemoveAttachment = async (e, inv) => {
    e.stopPropagation()
    setAttachBusyId(inv.id)
    try {
      await deleteInvoiceAttachment(inv.id)
      patchInvoice({ id: inv.id, has_attachment: false, attachment_filename: null })
      toast.success('PO attachment removed')
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setAttachBusyId(null)
    }
  }

  const isInvoice = docType === 'invoice'
  const isPO      = docType === 'purchase_order'
  const title     = isInvoice ? 'Invoices' : isPO ? 'Purchase Orders' : 'Quotes'
  const docPath   = isInvoice ? 'invoices' : isPO ? 'purchase-orders' : 'quotes'

  // The checkbox column drives both bulk mark-paid and bulk PDF download, so it's
  // always shown and every row is selectable.
  const allowBulkSelect = true
  // Bulk mark-paid (for one received payment covering many invoices). Not for
  // quotes — "paid" isn't part of their lifecycle.
  const allowBulkPaid = docType !== 'quote'
  const canMarkPaid = (inv) => inv.status !== 'paid' && inv.status !== 'cancelled'

  const toggleSelect = (id) => setSelectedIds(s => {
    const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n
  })
  const clearSelection = () => setSelectedIds(new Set())

  const allSelected = displayedInvoices.length > 0 && displayedInvoices.every(i => selectedIds.has(i.id))
  const toggleSelectAll = () => setSelectedIds(s => {
    const n = new Set(s)
    if (allSelected) displayedInvoices.forEach(i => n.delete(i.id))
    else displayedInvoices.forEach(i => n.add(i.id))
    return n
  })
  const selected = displayedInvoices.filter(i => selectedIds.has(i.id))
  const selectedPayable = selected.filter(canMarkPaid)
  const selectedTotal = selected.reduce((s, i) => s + Number(i.total || 0), 0)
  const selectedPayableTotal = selectedPayable.reduce((s, i) => s + Number(i.total || 0), 0)

  // Bulk PDF download — merge=false → ZIP of separate PDFs, merge=true → one merged PDF.
  const handleBulkDownload = async (ids, merge) => {
    const idSet = ids instanceof Set ? ids : new Set(ids)
    if (!idSet.size) return
    setDownloadingBulk(true)
    try {
      await downloadInvoicesBulk(idSet, { merge, theme })
      // Generating a draft's PDF advances it draft → ready on the backend; refresh.
      if (displayedInvoices.some(i => idSet.has(i.id) && i.status === 'draft')) load()
    } catch (e) {
      toast.error(errorMessage(e, 'Failed to download PDFs'))
    } finally {
      setDownloadingBulk(false)
    }
  }

  const handleMarkPaidSelected = async () => {
    if (!selectedPayable.length) return
    setPayingBulk(true)
    let ok = 0
    for (const inv of selectedPayable) {
      try {
        await updateInvoice(inv.id, { status: 'paid' })
        ok++
      } catch (e) { toast.error(errorMessage(e)) }
    }
    setPayingBulk(false)
    clearSelection()
    if (ok) {
      toast.success(`Marked ${ok} as paid`)
      load()
    }
  }

  return (
    <div style={styles.page}>
      <div className="page-header">
        <div>
          <h1 className="page-title">{title}</h1>
          <p className="page-subtitle">{displayedInvoices.length} {title.toLowerCase()} — {filterMonth ? `${MONTHS[filterMonth]} ` : ''}{filterYear}</p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <ExportButton
            title={`${title} Report — ${filterMonth ? `${MONTHS[filterMonth]} ` : ''}${filterYear}`}
            filename={`${docPath}-${filterYear}${filterMonth ? `-${String(filterMonth).padStart(2, '0')}` : ''}`}
            data={displayedInvoices}
            columns={[
              { header: 'Number',      key: 'invoice_number' },
              ...(isInvoice ? [{ header: 'POH', value: r => extractPOH(r) }] : []),
              { header: 'Bill To',     value: r => r.supplier?.name || r.customer?.name || '' },
              { header: 'Entity',      value: r => r.entity?.code || '' },
              { header: 'Status',      key: 'status' },
              { header: 'Issue Date',  value: r => formatDate(r.issue_date) },
              { header: 'Due Date',    value: r => formatDate(r.due_date) },
              { header: 'Subtotal',    value: r => parseFloat(r.subtotal || 0).toFixed(2) },
              { header: 'VAT',         value: r => parseFloat(r.vat_amount || 0).toFixed(2) },
              { header: 'Total',       value: r => parseFloat(r.total || 0).toFixed(2) },
            ]}
          />
          <DownloadAllMenu
            count={displayedInvoices.length}
            busy={downloadingBulk}
            onPick={(merge) => handleBulkDownload(displayedInvoices.map(i => i.id), merge)}
            label={title}
          />
          {isInvoice && (
            <button className="btn-ghost btn-sm" onClick={() => setShowImportPO(true)} title="Generate invoice from a PO Excel file">
              <Upload size={14} /> Import PO
            </button>
          )}
          {isInvoice && (
            <button className="btn-ghost btn-sm" onClick={() => setShowSplitPO(true)} title="Split a combined PO PDF into one PDF per order">
              <Scissors size={14} /> Split PO
            </button>
          )}
          <button className="btn-primary" onClick={() => navigate(`/${docPath}/new`)}>
            <Plus size={15} /> New {title.slice(0, -1)}
          </button>
        </div>
      </div>

      {/* Mini Stats Bar */}
      {!loading && (
        <div style={styles.statsBar}>
          <StatPill label="Draft" count={stats.draft} color="var(--text-muted)" bg="var(--bg-secondary)" />
          <StatPill
            label="Ready to Send"
            count={stats.ready}
            amount={stats.readyTotal}
            color="#a78bfa"
            bg="rgba(139,92,246,0.1)"
            highlight={stats.ready > 0}
            onClick={() => setFilterStatus(filterStatus === 'ready' ? '' : 'ready')}
          />
          <StatPill label="Sent" count={stats.sent} amount={stats.sentTotal} color="var(--accent)" bg="rgba(79,142,247,0.1)" />
          {!isInvoice && stats.accepted > 0 && (
            <StatPill label="Accepted" count={stats.accepted} amount={stats.acceptedTotal} color="#0d9488" bg="rgba(20,184,166,0.1)" />
          )}
          <StatPill label="Overdue" count={stats.overdue} amount={stats.overdueTotal} color="var(--danger)" bg="rgba(239,68,68,0.1)" />
          <StatPill label="Paid" count={stats.paid} amount={stats.paidTotal} color="var(--success)" bg="rgba(34,197,94,0.1)" />
        </div>
      )}

      {/* Filters */}
      <div style={styles.filters}>
        <div className="search-bar" style={{ flex: 1, maxWidth: 300 }}>
          <Search size={14} />
          <input placeholder={`Search ${title.toLowerCase()}...`} value={search} onChange={e => setSearch(e.target.value)} />
          {search && <button className="btn-icon" onClick={() => setSearch('')}><X size={13} /></button>}
        </div>
        {isAdmin && (
          <select value={filterEntity} onChange={e => setFilterEntity(e.target.value)} style={{ width: 180 }}>
            <option value="">All Entities</option>
            {entities.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
          </select>
        )}
        <select value={filterMonth} onChange={e => setFilterMonth(e.target.value ? parseInt(e.target.value) : '')} style={{ width: 130 }}>
          <option value="">All Months</option>
          {MONTHS.slice(1).map((m, i) => <option key={i + 1} value={i + 1}>{m}</option>)}
        </select>
        <select value={filterYear} onChange={e => setFilterYear(parseInt(e.target.value))} style={{ width: 90 }}>
          {years.map(y => <option key={y} value={y}>{y}</option>)}
        </select>
        <select value={filterStatus} onChange={e => setFilterStatus(e.target.value)} style={{ width: 160 }}>
          <option value="">All Statuses</option>
          <option value="draft">Draft</option>
          <option value="ready">Ready to Send</option>
          <option value="sent">Sent</option>
          {!isInvoice && <option value="accepted">Accepted</option>}
          <option value="paid">Paid</option>
          <option value="overdue">Overdue</option>
          {showCancelled && <option value="cancelled">Cancelled</option>}
        </select>
        {stats.cancelled > 0 && (
          <button
            className={showCancelled ? 'btn-ghost btn-sm' : 'btn-ghost btn-sm'}
            style={{ color: showCancelled ? 'var(--danger)' : 'var(--text-muted)', whiteSpace: 'nowrap' }}
            onClick={() => { setShowCancelled(v => !v); if (filterStatus === 'cancelled') setFilterStatus('') }}
          >
            <EyeOff size={13} />
            {showCancelled ? `Hide Cancelled (${stats.cancelled})` : `Show Cancelled (${stats.cancelled})`}
          </button>
        )}
      </div>

      <div className="table-wrapper">
        <table>
          <thead>
            <tr>
              {allowBulkSelect && (
                <th style={{ width: 28, textAlign: 'center' }}>
                  {displayedInvoices.length > 0 && (
                    <input
                      type="checkbox"
                      checked={allSelected}
                      onChange={toggleSelectAll}
                      title="Select all"
                      style={{ cursor: 'pointer' }}
                    />
                  )}
                </th>
              )}
              <SortableHeader label="Number" col="invoice_number" sort={sort} onSort={onSort} />
              <SortableHeader label="Supplier / Customer" col="recipient" sort={sort} onSort={onSort} />
              <SortableHeader label="Entity" col="entity_code" sort={sort} onSort={onSort} />
              {isInvoice && <th>Type</th>}
              {isInvoice && <SortableHeader label="Description" col="description" sort={sort} onSort={onSort} />}
              <SortableHeader label="Issue Date" col="issue_date" sort={sort} onSort={onSort} />
              <SortableHeader label="Due Date" col="due_date" sort={sort} onSort={onSort} />
              <SortableHeader label="Status" col="status" sort={sort} onSort={onSort} />
              <SortableHeader label="Total" col="total" sort={sort} onSort={onSort} className="text-right" />
              <th style={{ width: isInvoice ? 190 : 90 }}></th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td colSpan={(isInvoice ? 10 : 8) + (allowBulkSelect ? 1 : 0)} style={{ textAlign: 'center', padding: 40 }}><div className="spinner" style={{ margin: '0 auto' }} /></td></tr>
            ) : displayedInvoices.length === 0 ? (
              <tr><td colSpan={(isInvoice ? 10 : 8) + (allowBulkSelect ? 1 : 0)}>
                <div className="empty-state"><FileText size={32} /><p>No {title.toLowerCase()} found</p></div>
              </td></tr>
            ) : displayedInvoices.map(inv => (
              <tr key={inv.id} onClick={() => navigate(`/${docPath}/${inv.id}`)} style={{ cursor: 'pointer' }}>
                {allowBulkSelect && (
                  <td style={{ textAlign: 'center', width: 28 }} onClick={e => e.stopPropagation()}>
                    <input
                      type="checkbox"
                      checked={selectedIds.has(inv.id)}
                      onChange={() => toggleSelect(inv.id)}
                      title="Select"
                      style={{ cursor: 'pointer' }}
                    />
                  </td>
                )}
                <td className="font-mono text-accent" style={{ fontSize: 12 }}>{inv.invoice_number}</td>
                <td style={{ fontWeight: 500 }}>
                  {inv.supplier?.name || inv.customer?.name || '—'}
                  {inv.customer && <span style={{ fontSize: 10, marginLeft: 5, color: 'var(--accent)', fontWeight: 600 }}>CUST</span>}
                </td>
                <td><span style={styles.chip}>{inv.entity?.code || '—'}</span></td>
                {isInvoice && (
                  <td>
                    {isPoImport(inv)
                      ? <span style={{ display: 'inline-block', padding: '1px 7px', borderRadius: 4, fontSize: 11, fontWeight: 600, color: '#92400e', background: 'rgba(245,158,11,0.18)' }}>PO</span>
                      : <span className="text-muted">—</span>}
                  </td>
                )}
                {isInvoice && (
                  <td style={{ fontSize: 12, maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={invoiceDescription(inv)}>
                    {invoiceDescription(inv) || <span className="text-muted">—</span>}
                  </td>
                )}
                <td className="text-muted" style={{ fontSize: 12 }}>{formatDate(inv.issue_date)}</td>
                <td className="text-muted" style={{ fontSize: 12 }}>
                  <span style={inv.status === 'overdue' ? { color: 'var(--danger)' } : {}}>
                    {formatDate(inv.due_date)}
                  </span>
                </td>
                <td><span className={statusBadgeClass(inv.status)}>{statusLabel(inv.status)}</span></td>
                <td className="text-right font-bold">{formatCurrency(inv.total)}</td>
                <td style={{ textAlign: 'right' }} onClick={e => e.stopPropagation()}>
                  <div style={{ display: 'flex', gap: 2, justifyContent: 'flex-end' }}>
                    {inv.has_attachment ? (
                      <div style={{ position: 'relative', display: 'inline-flex' }}>
                        <button
                          className="btn-icon btn-ghost"
                          title="Choose what to download"
                          onClick={e => { e.stopPropagation(); setPdfMenuOpenId(id => id === inv.id ? null : inv.id) }}
                        >
                          <Download size={13} />
                        </button>
                        {pdfMenuOpenId === inv.id && (
                          <>
                            <div onClick={() => setPdfMenuOpenId(null)} style={{ position: 'fixed', inset: 0, zIndex: 100 }} />
                            <div style={{
                              position: 'absolute', top: 'calc(100% + 4px)', right: 0, zIndex: 101,
                              background: 'var(--bg-card)', border: '1px solid var(--border)',
                              borderRadius: 8, boxShadow: 'var(--shadow)', overflow: 'hidden', minWidth: 200,
                            }}>
                              <button onClick={e => { setPdfMenuOpenId(null); handlePdf(e, inv, true) }} style={menuItemStyle}>
                                Invoice + PO (merged)
                              </button>
                              <button onClick={e => { setPdfMenuOpenId(null); handlePdf(e, inv, false) }} style={menuItemStyle}>
                                Invoice only
                              </button>
                            </div>
                          </>
                        )}
                      </div>
                    ) : (
                      <button className="btn-icon btn-ghost" title="Download PDF" onClick={e => handlePdf(e, inv)}>
                        <Download size={13} />
                      </button>
                    )}
                    {isInvoice && isPoImport(inv) && (
                      inv.has_attachment ? (
                        <>
                          <button
                            className="btn-icon btn-ghost"
                            onClick={e => handleViewAttachment(e, inv)}
                            title={inv.attachment_filename ? `View attached PO (${inv.attachment_filename})` : 'View attached PO'}
                          >
                            <Eye size={13} color="var(--accent)" />
                          </button>
                          <button
                            className="btn-icon btn-ghost"
                            disabled={attachBusyId === inv.id}
                            onClick={e => openAttachPicker(e, inv)}
                            title="Replace attached PO"
                          >
                            <Upload size={12} />
                          </button>
                          <button
                            className="btn-icon btn-ghost"
                            disabled={attachBusyId === inv.id}
                            onClick={e => handleRemoveAttachment(e, inv)}
                            title="Remove attached PO"
                          >
                            <X size={12} color="var(--danger)" />
                          </button>
                        </>
                      ) : (
                        <button
                          className="btn-icon btn-ghost"
                          disabled={attachBusyId === inv.id}
                          onClick={e => openAttachPicker(e, inv)}
                          title="Attach PO PDF — included when downloading the invoice PDF"
                        >
                          <Paperclip size={13} color="var(--text-muted)" />
                        </button>
                      )
                    )}
                    {(inv.status === 'draft' || inv.status === 'ready') && (
                      <button
                        className="btn-icon btn-ghost"
                        title="Mark as Sent"
                        onClick={e => handleQuickStatus(e, inv, 'sent')}
                        style={{ color: 'var(--accent)' }}
                      >
                        <Send size={13} />
                      </button>
                    )}
                    {inv.status === 'sent' && docType === 'quote' && (
                      <button
                        className="btn-icon btn-ghost"
                        title="Mark as Accepted"
                        onClick={e => handleQuickStatus(e, inv, 'accepted')}
                        style={{ color: '#0d9488' }}
                      >
                        <CheckCircle size={13} />
                      </button>
                    )}
                    {inv.status !== 'cancelled' && inv.status !== 'paid' && (
                      <button
                        className="btn-icon btn-ghost"
                        title={`Cancel ${title.slice(0, -1)}`}
                        onClick={e => { e.stopPropagation(); setDeleteTarget(inv) }}
                        style={{ color: 'var(--danger)' }}
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
          {!loading && displayedInvoices.length > 0 && (
            <tfoot>
              {[
                { label: 'Paid', value: totals.paid, color: 'var(--success)' },
                { label: 'Outstanding', value: totals.outstanding, color: 'var(--danger)' },
                { label: 'Overall Total', value: totals.overall, color: 'var(--text)', strong: true },
              ].map((row, i) => (
                <tr key={i} style={row.strong ? { borderTop: '2px solid var(--border)' } : {}}>
                  <td
                    colSpan={(allowBulkSelect ? 1 : 0) + 6 + (isInvoice ? 2 : 0)}
                    className="text-right text-muted"
                    style={{ fontWeight: row.strong ? 700 : 600, fontSize: 12, paddingTop: row.strong ? 10 : 4, paddingBottom: 4 }}
                  >
                    {row.label}
                  </td>
                  <td
                    className="text-right"
                    style={{ fontWeight: row.strong ? 800 : 700, fontSize: row.strong ? 14 : 13, color: row.color, paddingTop: row.strong ? 10 : 4, paddingBottom: 4 }}
                  >
                    {formatCurrency(row.value)}
                  </td>
                  <td></td>
                </tr>
              ))}
            </tfoot>
          )}
        </table>
      </div>

      {/* Bulk action bar — floats while rows are selected */}
      {selected.length > 0 && (
        <div style={{
          position: 'fixed', bottom: 24, left: '50%', transform: 'translateX(-50%)',
          display: 'flex', alignItems: 'center', gap: 12, zIndex: 900,
          background: 'var(--bg-surface)', border: '1px solid var(--border)',
          borderRadius: 10, padding: '10px 16px',
          boxShadow: '0 6px 24px rgba(0,0,0,0.18)',
        }}>
          <span style={{ fontSize: 13, fontWeight: 600 }}>
            {selected.length} selected
            <span style={{ color: 'var(--text-muted)', fontWeight: 500 }}> · </span>
            {formatCurrency(selectedTotal)}
          </span>
          <button
            onClick={() => handleBulkDownload(selectedIds, false)}
            disabled={downloadingBulk}
            title="Download selected as a ZIP of separate PDFs"
            style={{
              display: 'flex', alignItems: 'center', gap: 6,
              padding: '7px 14px', borderRadius: 7, border: '1px solid var(--border)',
              background: 'var(--bg-card)', color: 'var(--text-primary)', fontWeight: 600, fontSize: 13,
              cursor: downloadingBulk ? 'default' : 'pointer', opacity: downloadingBulk ? 0.6 : 1,
            }}>
            <FileArchive size={15} />
            ZIP
          </button>
          <button
            onClick={() => handleBulkDownload(selectedIds, true)}
            disabled={downloadingBulk}
            title="Download selected as one merged PDF"
            style={{
              display: 'flex', alignItems: 'center', gap: 6,
              padding: '7px 14px', borderRadius: 7, border: '1px solid var(--border)',
              background: 'var(--bg-card)', color: 'var(--text-primary)', fontWeight: 600, fontSize: 13,
              cursor: downloadingBulk ? 'default' : 'pointer', opacity: downloadingBulk ? 0.6 : 1,
            }}>
            <Files size={15} />
            Merged PDF
          </button>
          {allowBulkPaid && selectedPayable.length > 0 && (
            <button
              onClick={handleMarkPaidSelected}
              disabled={payingBulk}
              style={{
                display: 'flex', alignItems: 'center', gap: 6,
                padding: '7px 16px', borderRadius: 7, border: 'none',
                background: '#16a34a', color: '#fff', fontWeight: 600, fontSize: 13,
                cursor: payingBulk ? 'default' : 'pointer', opacity: payingBulk ? 0.6 : 1,
              }}>
              <CheckCircle size={15} />
              {payingBulk ? 'Marking…' : `Mark paid (${selectedPayable.length} · ${formatCurrency(selectedPayableTotal)})`}
            </button>
          )}
          <button
            onClick={clearSelection}
            disabled={payingBulk || downloadingBulk}
            className="btn-ghost"
            style={{ fontSize: 13, padding: '6px 10px' }}>
            Clear
          </button>
        </div>
      )}

      {showImportPO && <ImportPOModal onClose={() => setShowImportPO(false)} entities={entities} onImported={load} />}
      {showSplitPO && <SplitPOModal onClose={() => setShowSplitPO(false)} />}

      {/* Shared hidden picker for PO attachments (targeted per row) */}
      <input
        ref={attachInputRef}
        type="file"
        accept="application/pdf"
        style={{ display: 'none' }}
        onChange={handleAttachFile}
      />

      <DeleteModal
        isOpen={!!deleteTarget}
        onClose={() => setDeleteTarget(null)}
        title={`Cancel ${title.slice(0, -1)}`}
        description={deleteTarget
          ? `${deleteTarget.invoice_number} — ${formatCurrency(deleteTarget.total)} will be set to Cancelled status.`
          : ''}
        onDelete={async () => {
          try {
            await deleteInvoice(deleteTarget.id)
            toast.success(`${title.slice(0, -1)} cancelled`)
            setDeleteTarget(null)
            load()
          } catch (err) {
            toast.error(errorMessage(err, 'Failed to cancel'))
          }
        }}
      />
    </div>
  )
}

// Header dropdown: download every currently-displayed document, either as a ZIP
// of separate PDFs or as one merged PDF.
function DownloadAllMenu({ count, busy, onPick, label }) {
  const [open, setOpen] = useState(false)
  const ref = useRef(null)
  useEffect(() => {
    if (!open) return
    const handler = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open])

  const noData = count === 0
  const pick = (merge) => { setOpen(false); onPick(merge) }

  return (
    <div ref={ref} style={{ position: 'relative', display: 'inline-flex' }}>
      <button
        className="btn-ghost btn-sm"
        onClick={() => setOpen(o => !o)}
        disabled={busy || noData}
        title={noData ? `No ${label?.toLowerCase() || 'documents'} to download` : (busy ? 'Preparing download…' : 'Download all as PDF')}
        style={{ display: 'flex', alignItems: 'center', gap: 5 }}
      >
        <Download size={14} />
        {busy ? 'Downloading…' : 'Download All'}
        <ChevronDown size={11} style={{ opacity: 0.6, marginLeft: 1 }} />
      </button>
      {open && (
        <div style={{
          position: 'absolute', top: 'calc(100% + 4px)', right: 0, zIndex: 100,
          background: 'var(--bg-card)', border: '1px solid var(--border)',
          borderRadius: 8, boxShadow: 'var(--shadow)', overflow: 'hidden', minWidth: 210,
        }}>
          <button onClick={() => pick(false)} style={menuItemStyle}>
            <FileArchive size={14} style={{ color: 'var(--accent)' }} />
            All as ZIP ({count})
          </button>
          <button onClick={() => pick(true)} style={menuItemStyle}>
            <Files size={14} style={{ color: '#dc2626' }} />
            All as merged PDF ({count})
          </button>
        </div>
      )}
    </div>
  )
}

const menuItemStyle = {
  display: 'flex', alignItems: 'center', gap: 9,
  width: '100%', padding: '9px 14px',
  background: 'none', border: 'none', cursor: 'pointer',
  fontSize: 13, color: 'var(--text-primary)', textAlign: 'left',
}

function StatPill({ label, count, amount, color, bg, highlight, onClick }) {
  return (
    <div
      onClick={onClick}
      style={{
        ...styles.statPill,
        background: bg,
        borderColor: highlight ? color : color + '40',
        borderWidth: highlight ? 1.5 : 1,
        cursor: onClick ? 'pointer' : 'default',
        boxShadow: highlight ? `0 0 0 3px ${color}22` : 'none',
        transition: 'box-shadow 0.15s',
      }}
    >
      <span style={{ fontSize: 11, color: highlight ? color : 'var(--text-muted)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.5 }}>{label}</span>
      <span style={{ fontSize: 20, fontWeight: 800, color, lineHeight: 1.1 }}>{count}</span>
      {amount !== undefined && (
        <span style={{ fontSize: 11, color, fontWeight: 600 }}>{formatCurrency(amount)}</span>
      )}
    </div>
  )
}

const styles = {
  page: { padding: 'var(--page-pad)', flex: 1 },
  statsBar: { display: 'flex', gap: 12, marginBottom: 20 },
  statPill: {
    display: 'flex', flexDirection: 'column', gap: 2,
    padding: '10px 16px', borderRadius: 8, border: '1px solid transparent',
    minWidth: 120,
  },
  filters: { display: 'flex', gap: 12, marginBottom: 16, alignItems: 'center', flexWrap: 'wrap' },
  chip: {
    background: 'var(--accent-dim)', color: 'var(--accent)',
    fontSize: 10, fontWeight: 700, padding: '2px 7px',
    borderRadius: 4, letterSpacing: 0.5,
  },
}
