'use strict';
'use client';

import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import api from '@/lib/api';

interface PaymentRecordSummary {
  amount: number;
  paymentDate: string;
  paymentMode: string;
  transactionReference: string | null;
}

interface BillRegisterRow {
  sn: number;
  id: string;
  billDate: string;
  billNo: string;
  clientName: string;
  gstNo: string;
  guestName?: string;
  basicAmt: number;
  ptTaxes: number;
  igst: number;
  cgst: number;
  sgst: number;
  total: number;
  paidAmount: number;
  netBalance: number;
  paymentStatus: string;
  paymentRecords: PaymentRecordSummary[];
  paymentDetails: string;
}

interface DashboardUser {
  role?: string;
}

interface CustomerOption {
  id: string;
  name: string;
  gstNumber?: string | null;
}

interface BookingOption {
  guestName?: string | null;
  employeeId?: string | null;
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

export default function BillRegisterPage() {
  const router = useRouter();
  const [user, setUser] = useState<DashboardUser | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Form Filter State
  const [gstOption, setGstOption] = useState<'SERVICES_TAX' | 'GST' | 'BOTH'>('GST');
  const [customerId, setCustomerId] = useState('');
  const [state, setState] = useState('');
  const [city, setCity] = useState('');
  const [gstNo, setGstNo] = useState('');
  const [guestName, setGuestName] = useState('');
  const [fileCode, setFileCode] = useState('');
  const [employeeId, setEmployeeId] = useState('');
  const [billDateFrom, setBillDateFrom] = useState('');
  const [billDateTo, setBillDateTo] = useState('');
  const [monthOf, setMonthOf] = useState('');
  const [dutyDateFrom, setDutyDateFrom] = useState('');
  const [dutyDateTo, setDutyDateTo] = useState('');
  const [billCoverNo, setBillCoverNo] = useState('');
  const [recordPayment, setRecordPayment] = useState(false);

  // Dropdown data options
  const [customers, setCustomers] = useState<CustomerOption[]>([]);
  const [gstOptions, setGstOptions] = useState<string[]>([]);
  const [guestOptions, setGuestOptions] = useState<string[]>([]);
  const [employeeOptions, setEmployeeOptions] = useState<string[]>([]);

  // Results list
  const [results, setResults] = useState<BillRegisterRow[]>([]);
  const [searched, setSearched] = useState(false);

  useEffect(() => {
    const token = api.getToken();
    const currentUser = api.getUser();
    if (!token || !currentUser) {
      router.push('/login');
    } else {
      const params = new URLSearchParams(window.location.search);
      const shouldRecordPayment = params.get('recordPayment') === 'true';
      void Promise.resolve().then(() => {
        setUser(currentUser as DashboardUser);
        if (shouldRecordPayment) setRecordPayment(true);
      });
    }
  }, [router]);

  const loadDropdownOptions = async () => {
    try {
      // Fetch customers
      const custRes = await api.request<{ data: CustomerOption[] }>('/customers?limit=500');
      const custList = custRes.data || [];
      setCustomers(custList);

      const uniqueGsts = Array.from(new Set(custList.map((c) => c.gstNumber).filter((gst): gst is string => Boolean(gst))));
      setGstOptions(uniqueGsts.sort());

      // Fetch bookings to compile unique guest names and employee IDs
      const bookingsRes = await api.request<{ data: BookingOption[] }>('/bookings?limit=500');
      const bookings = bookingsRes.data || [];

      const guests = Array.from(new Set(bookings.map((b) => b.guestName).filter((guest): guest is string => Boolean(guest))));
      const employees = Array.from(new Set(bookings.map((b) => b.employeeId).filter((employee): employee is string => Boolean(employee))));

      setGuestOptions(guests.sort());
      setEmployeeOptions(employees.sort());
    } catch (err: unknown) {
      console.warn('Failed to load dropdown filters:', getErrorMessage(err, 'Unknown error'));
    }
  };

  useEffect(() => {
    if (user) {
      void Promise.resolve().then(loadDropdownOptions);
    }
  }, [user]);

  const buildQueryString = () => {
    const params = new URLSearchParams();
    params.append('gstOption', gstOption);
    if (customerId) params.append('customerId', customerId);
    if (state) params.append('state', state);
    if (city) params.append('city', city);
    if (gstNo) params.append('gstNo', gstNo);
    if (guestName) params.append('guestName', guestName);
    if (employeeId) params.append('employeeId', employeeId);
    if (billDateFrom) params.append('billDateFrom', billDateFrom);
    if (billDateTo) params.append('billDateTo', billDateTo);
    if (monthOf) params.append('monthOf', monthOf);
    if (dutyDateFrom) params.append('dutyDateFrom', dutyDateFrom);
    if (dutyDateTo) params.append('dutyDateTo', dutyDateTo);
    if (billCoverNo) params.append('billCoverNo', billCoverNo);
    if (recordPayment) params.append('recordPayment', 'true');
    return params.toString();
  };

  const handleViewInGrid = async () => {
    setLoading(true);
    setError(null);
    try {
      const q = buildQueryString();
      const res = await api.request(`/reports/bill-register?${q}`, { bypassCache: true });
      setResults(res || []);
      setSearched(true);
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'Failed to fetch register data'));
    } finally {
      setLoading(false);
    }
  };

  const handlePrintExport = () => {
    const q = buildQueryString();
    const baseUrl = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000/api/v1';
    const token = api.getToken();
    
    setLoading(true);
    fetch(`${baseUrl}/reports/bill-register/pdf?${q}`, {
      headers: {
        Authorization: `Bearer ${token || ''}`,
      },
    })
      .then((res) => {
        if (!res.ok) throw new Error('PDF download failed');
        return res.blob();
      })
      .then((blob) => {
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `bill-register-${Date.now()}.pdf`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.URL.revokeObjectURL(url);
      })
      .catch((err: unknown) => setError(getErrorMessage(err, 'PDF download failed')))
      .finally(() => setLoading(false));
  };

  const handleViewInReport = () => {
    const q = buildQueryString();
    const baseUrl = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000/api/v1';
    const token = api.getToken();

    setLoading(true);
    fetch(`${baseUrl}/reports/bill-register/pdf?${q}`, {
      headers: {
        Authorization: `Bearer ${token || ''}`,
      },
    })
      .then((res) => {
        if (!res.ok) throw new Error('PDF rendering failed');
        return res.blob();
      })
      .then((blob) => {
        const url = window.URL.createObjectURL(blob);
        window.open(url, '_blank');
      })
      .catch((err: unknown) => setError(getErrorMessage(err, 'PDF rendering failed')))
      .finally(() => setLoading(false));
  };

  const handleCancel = () => {
    setGstOption('GST');
    setCustomerId('');
    setState('');
    setCity('');
    setGstNo('');
    setGuestName('');
    setFileCode('');
    setEmployeeId('');
    setBillDateFrom('');
    setBillDateTo('');
    setMonthOf('');
    setDutyDateFrom('');
    setDutyDateTo('');
    setBillCoverNo('');
    setRecordPayment(false);
    setResults([]);
    setSearched(false);
    setError(null);
  };

  if (!user) return null;

  // Aggregate values for grid totals row
  const totalBasic = results.reduce((sum, r) => sum + r.basicAmt, 0);
  const totalPtTaxes = results.reduce((sum, r) => sum + r.ptTaxes, 0);
  const totalIgst = results.reduce((sum, r) => sum + r.igst, 0);
  const totalCgst = results.reduce((sum, r) => sum + r.cgst, 0);
  const totalSgst = results.reduce((sum, r) => sum + r.sgst, 0);
  const totalGrand = results.reduce((sum, r) => sum + r.total, 0);
  const totalPaid = results.reduce((sum, r) => sum + (r.paidAmount || 0), 0);
  const totalNetBalance = results.reduce((sum, r) => sum + (r.netBalance || 0), 0);

  return (
    <div className="p-8 max-w-7xl mx-auto space-y-8">
      {/* Title */}
      <div className="flex items-center gap-3">
        <button
          onClick={() => router.push('/dashboard/reports')}
          className="p-2 bg-white border border-slate-200 hover:border-slate-300 text-slate-600 hover:text-slate-900 rounded-lg shadow-sm transition"
          title="Back to Reports Dashboard"
        >
          <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2.5} stroke="currentColor" className="w-4 h-4">
            <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 19.5 8.25 12l7.5-7.5" />
          </svg>
        </button>
        <div>
          <h1 className="text-2xl font-bold text-[#0F172A] tracking-tight">Tax Register & Bill Cover Reports</h1>
          <p className="text-sm text-[#64748B] mt-0.5">Generate compliant bill registers and filter invoice records for corporate ledger reporting.</p>
        </div>
      </div>

      {error && (
        <div className="p-4 bg-rose-50 border border-rose-200 rounded-xl text-rose-800 text-sm font-medium">
          {error}
        </div>
      )}

      {/* Control Panel Mockup */}
      <div className="bg-[#FAF9F6] border border-[#E2E8F0] rounded-xl p-6 shadow-sm space-y-6">
        <h3 className="text-sm font-bold text-[#0F172A] uppercase tracking-wider border-b border-[#E2E8F0] pb-2">
          Bill Cover Filters
        </h3>

        {/* GST / Services Tax Radios & Record Payment Checkbox */}
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="space-y-2">
            <label className="block text-xs font-bold text-[#64748B] uppercase tracking-wide">
              Service Tax & GST Type
            </label>
            <div className="flex items-center gap-6 text-sm font-medium text-[#0F172A]">
              <label className="flex items-center gap-2 cursor-pointer select-none">
                <input
                  type="radio"
                  name="gstOption"
                  checked={gstOption === 'SERVICES_TAX'}
                  onChange={() => setGstOption('SERVICES_TAX')}
                  className="w-4 h-4 text-blue-600 focus:ring-blue-500 border-slate-300"
                />
                <span>Services Tax</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer select-none">
                <input
                  type="radio"
                  name="gstOption"
                  checked={gstOption === 'GST'}
                  onChange={() => setGstOption('GST')}
                  className="w-4 h-4 text-blue-600 focus:ring-blue-500 border-slate-300"
                />
                <span>GST</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer select-none">
                <input
                  type="radio"
                  name="gstOption"
                  checked={gstOption === 'BOTH'}
                  onChange={() => setGstOption('BOTH')}
                  className="w-4 h-4 text-blue-600 focus:ring-blue-500 border-slate-300"
                />
                <span>BOTH</span>
              </label>
            </div>
          </div>

          <label className="flex items-start gap-2.5 bg-white border border-[#E2E8F0] hover:border-blue-300 rounded-lg px-4 py-2.5 cursor-pointer select-none shadow-sm transition">
            <input
              type="checkbox"
              checked={recordPayment}
              onChange={(e) => setRecordPayment(e.target.checked)}
              className="mt-0.5 w-4 h-4 rounded text-blue-600 focus:ring-blue-500 border-slate-300 cursor-pointer"
            />
            <div>
              <span className="block text-xs font-bold text-[#0F172A] uppercase tracking-wide">
                Record Payment
              </span>
              <span className="block text-[11px] text-[#64748B]">
                Show payment received, payment details & net balance per bill
              </span>
            </div>
          </label>
        </div>

        {/* Inputs Grid */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-x-6 gap-y-4 text-xs">
          {/* Client Name */}
          <div className="space-y-1.5">
            <label className="block font-bold text-[#64748B] uppercase tracking-wide">Client Name</label>
            <select
              value={customerId}
              onChange={(e) => setCustomerId(e.target.value)}
              className="w-full bg-white border border-[#E2E8F0] px-3 py-2 rounded-lg text-[#0F172A] font-medium focus:outline-none focus:border-blue-500 transition"
            >
              <option value="">-Select Client-</option>
              {customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>

          {/* State */}
          <div className="space-y-1.5">
            <label className="block font-bold text-[#64748B] uppercase tracking-wide">State</label>
            <input
              type="text"
              placeholder="-Type State-"
              value={state}
              onChange={(e) => setState(e.target.value)}
              className="w-full bg-white border border-[#E2E8F0] px-3 py-2 rounded-lg text-[#0F172A] font-medium focus:outline-none focus:border-blue-500 transition"
            />
          </div>

          {/* City */}
          <div className="space-y-1.5">
            <label className="block font-bold text-[#64748B] uppercase tracking-wide">City</label>
            <input
              type="text"
              placeholder="-Type City-"
              value={city}
              onChange={(e) => setCity(e.target.value)}
              className="w-full bg-white border border-[#E2E8F0] px-3 py-2 rounded-lg text-[#0F172A] font-medium focus:outline-none focus:border-blue-500 transition"
            />
          </div>

          {/* GST No. */}
          <div className="space-y-1.5">
            <label className="block font-bold text-[#64748B] uppercase tracking-wide">GST No.</label>
            <input
              type="text"
              placeholder="-Type / Select GST No.-"
              value={gstNo}
              onChange={(e) => setGstNo(e.target.value.toUpperCase())}
              list="gst-options"
              className="w-full bg-white border border-[#E2E8F0] px-3 py-2 rounded-lg text-[#0F172A] font-medium focus:outline-none focus:border-blue-500 transition uppercase"
            />
            <datalist id="gst-options">
              {gstOptions.map((g) => (
                <option key={g} value={g} />
              ))}
            </datalist>
          </div>

          {/* File Code */}
          <div className="space-y-1.5">
            <label className="block font-bold text-[#64748B] uppercase tracking-wide">File Code</label>
            <input
              type="text"
              placeholder="e.g. F-CODE"
              value={fileCode}
              onChange={(e) => setFileCode(e.target.value)}
              className="w-full bg-white border border-[#E2E8F0] px-3 py-2 rounded-lg text-[#0F172A] font-medium focus:outline-none focus:border-blue-500 transition"
            />
          </div>

          {/* Employee ID */}
          <div className="space-y-1.5">
            <label className="block font-bold text-[#64748B] uppercase tracking-wide">Employee ID</label>
            <select
              value={employeeId}
              onChange={(e) => setEmployeeId(e.target.value)}
              className="w-full bg-white border border-[#E2E8F0] px-3 py-2 rounded-lg text-[#0F172A] font-medium focus:outline-none focus:border-blue-500 transition"
            >
              <option value="">-Select Employee ID-</option>
              {employeeOptions.map((emp) => (
                <option key={emp} value={emp}>
                  {emp}
                </option>
              ))}
            </select>
          </div>

          {/* Bill Date From */}
          <div className="space-y-1.5">
            <label className="block font-bold text-[#64748B] uppercase tracking-wide">Bill Date From</label>
            <input
              type="date"
              value={billDateFrom}
              onChange={(e) => setBillDateFrom(e.target.value)}
              className="w-full bg-white border border-[#E2E8F0] px-3 py-2 rounded-lg text-[#0F172A] font-medium focus:outline-none focus:border-blue-500 transition"
            />
          </div>

          {/* Bill Date To */}
          <div className="space-y-1.5">
            <label className="block font-bold text-[#64748B] uppercase tracking-wide">Bill Date To (Date To)</label>
            <input
              type="date"
              value={billDateTo}
              onChange={(e) => setBillDateTo(e.target.value)}
              className="w-full bg-white border border-[#E2E8F0] px-3 py-2 rounded-lg text-[#0F172A] font-medium focus:outline-none focus:border-blue-500 transition"
            />
          </div>

          {/* Month Of */}
          <div className="space-y-1.5">
            <label className="block font-bold text-[#64748B] uppercase tracking-wide">Month Of</label>
            <input
              type="month"
              value={monthOf}
              onChange={(e) => setMonthOf(e.target.value)}
              className="w-full bg-white border border-[#E2E8F0] px-3 py-2 rounded-lg text-[#0F172A] font-medium focus:outline-none focus:border-blue-500 transition"
            />
          </div>

          {/* Duty Date From */}
          <div className="space-y-1.5">
            <label className="block font-bold text-[#64748B] uppercase tracking-wide">Duty Date From</label>
            <input
              type="date"
              value={dutyDateFrom}
              onChange={(e) => setDutyDateFrom(e.target.value)}
              className="w-full bg-white border border-[#E2E8F0] px-3 py-2 rounded-lg text-[#0F172A] font-medium focus:outline-none focus:border-blue-500 transition"
            />
          </div>

          {/* Duty Date To */}
          <div className="space-y-1.5">
            <label className="block font-bold text-[#64748B] uppercase tracking-wide">Duty Date To (Date To)</label>
            <input
              type="date"
              value={dutyDateTo}
              onChange={(e) => setDutyDateTo(e.target.value)}
              className="w-full bg-white border border-[#E2E8F0] px-3 py-2 rounded-lg text-[#0F172A] font-medium focus:outline-none focus:border-blue-500 transition"
            />
          </div>

          {/* Bill Cover No */}
          <div className="space-y-1.5">
            <label className="block font-bold text-[#64748B] uppercase tracking-wide">Bill Cover No (Search Bill No)</label>
            <input
              type="text"
              placeholder="e.g. 121"
              value={billCoverNo}
              onChange={(e) => setBillCoverNo(e.target.value)}
              className="w-full bg-white border border-[#E2E8F0] px-3 py-2 rounded-lg text-[#0F172A] font-medium focus:outline-none focus:border-blue-500 transition"
            />
          </div>
        </div>

        {/* Action Buttons Row */}
        <div className="flex flex-wrap items-center gap-3 pt-4 border-t border-[#E2E8F0]">
          <button
            onClick={handleViewInGrid}
            disabled={loading}
            className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white font-bold rounded-lg shadow-sm transition flex items-center gap-2"
          >
            {loading ? 'Processing...' : 'View In Grid'}
          </button>
          
          <button
            onClick={handleViewInReport}
            disabled={loading}
            className="px-5 py-2 bg-[#059669] hover:bg-[#047857] text-white font-bold rounded-lg shadow-sm transition"
          >
            View In Report
          </button>

          <button
            onClick={handlePrintExport}
            disabled={loading}
            className="px-5 py-2 bg-slate-800 hover:bg-slate-900 text-white font-bold rounded-lg shadow-sm transition"
          >
            Print Export
          </button>

          <button
            onClick={handleCancel}
            disabled={loading}
            className="px-5 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-lg transition"
          >
            Cancel
          </button>
        </div>
      </div>

      {/* Grid Results Section */}
      {searched && (
        <div className="bg-white border border-[#E2E8F0] rounded-xl overflow-hidden shadow-sm space-y-4">
          <div className="p-4 bg-slate-50 border-b border-[#E2E8F0] flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-xs font-bold text-[#0F172A] uppercase tracking-wider">
              {recordPayment ? 'Bill & Payment Register Result Grid' : 'Bill Register Result Grid'}
            </h3>
            <span className="text-xs bg-blue-50 text-blue-600 font-bold px-2.5 py-1 rounded-md border border-blue-200">
              Matched: {results.length} bills
            </span>
          </div>

          {recordPayment && results.length > 0 && (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 px-4 pt-2">
              <div className="bg-slate-50 border border-[#E2E8F0] rounded-lg p-3">
                <div className="text-[10px] font-bold text-[#64748B] uppercase tracking-wider">Gross Billed Amount</div>
                <div className="text-base font-bold text-[#0F172A] mt-0.5">
                  INR {totalGrand.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </div>
              </div>
              <div className="bg-emerald-50/40 border border-emerald-200 rounded-lg p-3">
                <div className="text-[10px] font-bold text-emerald-700 uppercase tracking-wider">Total Payment Received</div>
                <div className="text-base font-bold text-emerald-700 mt-0.5">
                  INR {totalPaid.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </div>
              </div>
              <div className="bg-rose-50/40 border border-rose-200 rounded-lg p-3">
                <div className="text-[10px] font-bold text-rose-700 uppercase tracking-wider">Total Net Balance Due</div>
                <div className={`text-base font-bold mt-0.5 ${totalNetBalance > 0 ? 'text-rose-700' : 'text-emerald-700'}`}>
                  INR {totalNetBalance.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </div>
              </div>
            </div>
          )}

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="bg-slate-50/80 border-b border-[#E2E8F0] text-[#64748B] font-bold select-none uppercase tracking-wider">
                  <th className="py-2.5 px-4 text-center">S.N</th>
                  <th className="py-2.5 px-4">Bill Date</th>
                  <th className="py-2.5 px-4">Bill No</th>
                  <th className="py-2.5 px-4">Client Name</th>
                  <th className="py-2.5 px-4">GST No.</th>
                  <th className="py-2.5 px-4 text-right">Basic Amt</th>
                  <th className="py-2.5 px-4 text-right">P/T/Taxes</th>
                  <th className="py-2.5 px-4 text-right">IGST</th>
                  <th className="py-2.5 px-4 text-right">CGST</th>
                  <th className="py-2.5 px-4 text-right">SGST</th>
                  <th className="py-2.5 px-4 text-right">Total</th>
                  {recordPayment && (
                    <>
                      <th className="py-2.5 px-4 text-right text-emerald-700">Payment Received</th>
                      <th className="py-2.5 px-4 text-right text-rose-700">Net Balance</th>
                      <th className="py-2.5 px-4">Payment Info</th>
                    </>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0]/80 text-[#0F172A] font-medium">
                {results.map((row) => (
                  <tr key={row.id} className="hover:bg-slate-50/30 transition-colors">
                    <td className="py-3 px-4 text-center text-[#64748B] font-bold">{row.sn}</td>
                    <td className="py-3 px-4">{row.billDate}</td>
                    <td className="py-3 px-4 font-mono font-bold text-blue-600">{row.billNo}</td>
                    <td className="py-3 px-4 max-w-[150px] truncate" title={row.clientName}>{row.clientName}</td>
                    <td className="py-3 px-4 max-w-[130px] font-mono text-slate-700 truncate" title={row.gstNo || '-'}>{row.gstNo || '-'}</td>
                    <td className="py-3 px-4 text-right">INR {row.basicAmt.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                    <td className="py-3 px-4 text-right">INR {row.ptTaxes.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                    <td className="py-3 px-4 text-right text-slate-500">{row.igst.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                    <td className="py-3 px-4 text-right text-slate-500">{row.cgst.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                    <td className="py-3 px-4 text-right text-slate-500">{row.sgst.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                    <td className="py-3 px-4 text-right font-bold text-slate-900 bg-slate-50/20">INR {row.total.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                    {recordPayment && (
                      <>
                        <td className="py-3 px-4 text-right font-semibold text-emerald-700">
                          INR {(row.paidAmount || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </td>
                        <td className={`py-3 px-4 text-right font-bold ${(row.netBalance || 0) > 0 ? 'text-rose-700' : 'text-emerald-700'}`}>
                          INR {(row.netBalance || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </td>
                        <td className="py-3 px-4 min-w-[170px]">
                          <span
                            className={`inline-block text-[10px] font-bold px-2 py-0.5 rounded-full ${
                              row.paymentStatus === 'PAID'
                                ? 'bg-emerald-100 text-emerald-800'
                                : row.paymentStatus === 'PARTIAL'
                                  ? 'bg-amber-100 text-amber-800'
                                  : 'bg-rose-100 text-rose-800'
                            }`}
                          >
                            {row.paymentStatus}
                          </span>
                          <div className="text-[10px] text-[#64748B] mt-1 leading-snug">
                            {row.paymentDetails}
                          </div>
                        </td>
                      </>
                    )}
                  </tr>
                ))}
                {results.length === 0 && (
                  <tr>
                    <td colSpan={recordPayment ? 14 : 11} className="py-8 text-center text-slate-400 font-semibold">
                      No matching invoices found. Try adjusting filter criteria.
                    </td>
                  </tr>
                )}
                {results.length > 0 && (
                  <tr className="bg-slate-100/50 font-bold border-t border-slate-300">
                    <td colSpan={5} className="py-3 px-4 text-right">TOTAL</td>
                    <td className="py-3 px-4 text-right">INR {totalBasic.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                    <td className="py-3 px-4 text-right">INR {totalPtTaxes.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                    <td className="py-3 px-4 text-right">INR {totalIgst.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                    <td className="py-3 px-4 text-right">INR {totalCgst.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                    <td className="py-3 px-4 text-right">INR {totalSgst.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                    <td className="py-3 px-4 text-right text-blue-600">INR {totalGrand.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                    {recordPayment && (
                      <>
                        <td className="py-3 px-4 text-right text-emerald-700">
                          INR {totalPaid.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </td>
                        <td className={`py-3 px-4 text-right ${totalNetBalance > 0 ? 'text-rose-700' : 'text-emerald-700'}`}>
                          INR {totalNetBalance.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </td>
                        <td className="py-3 px-4 text-slate-500 text-[10px]">
                          {results.filter((r) => r.paymentStatus === 'PAID').length}/{results.length} Paid
                        </td>
                      </>
                    )}
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
